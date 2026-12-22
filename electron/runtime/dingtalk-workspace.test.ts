import { test } from 'node:test'
import * as assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, writeFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { createRequire } from 'node:module'
import { createHash } from 'node:crypto'
import type { ScheduledDefinition, ScheduledOccurrence, ScheduledSnapshot } from '../../src/shared/scheduled-tasks'
import { ConnectorStore } from '../data/connector-store'
import { DingTalkWorkspaceStore } from '../data/dingtalk-workspace-store'
import { ScheduledTaskStore, type ScheduledRepository } from '../data/scheduled-task-store'
import { connectorIdSchema, type ConnectorId } from '../../src/shared/connectors'
import { ScheduledTaskService } from '../service/scheduled-task-service'
import { ConnectorRegistry } from './connector-registry'
import type { TaskOwnerScope } from '../data/scope-path'
import type { ConnectorCommandResult, ConnectorRuntimePort } from '../domain/connectors'
import { addLogSink, type LogRecord } from '../common/logger'
import { ScheduledOperations } from '../service/scheduled-operations'
import { DingTalkWorkspaceRuntime } from './dingtalk-workspace'
import { ManagedConnector } from './managed-connector'
import { describeScheduledDingTalkOperation, dingTalkFailureReason, evaluateDingTalkCommand, isScheduledDingTalkReadOnly, validateDingTalkArgs, runDingTalk, type DingTalkRunner } from './dingtalk-command'
import { prepareDingTalkBinary } from './dingtalk-assets'

const owner = { enterpriseId: 'e', memberId: 'a' }
const other = { enterpriseId: 'e', memberId: 'b' }

test('scheduled operation descriptions use known command tokens, never arbitrary positional text', () => {
  const args = ['aitable', 'record', 'group-stats', '--base-id', 'private-base', '--stats', 'private-formula']
  assert.deepEqual(describeScheduledDingTalkOperation(args), { identity: ['command', args], dingTalkAction: 'aitable record group-stats' })
  for (const unknown of [['aitable', 'record group-stats'], ['aitable', 'record', 'private-command']]) {
    assert.deepEqual(describeScheduledDingTalkOperation(unknown), { identity: ['command', unknown] })
  }
  assert.equal(dingTalkFailureReason('{"status":"error","summary":"table not found"}'), 'resource-not-found')
  assert.equal(dingTalkFailureReason('{"error":{"category":"authentication","message":"sensitive payload"}}'), 'authentication-required')
  assert.equal(dingTalkFailureReason('{"summary":"record not found: private record"}'), undefined)
  assert.equal(dingTalkFailureReason('raw connector output'), undefined)
})

test('scheduled AI table reads require a known command and exact flags without changing interactive approval', () => {
  const scope = ['--base-id', 'base', '--table-id=table']
  const reads = [
    ['base', 'search', '--query', 'Sales', '--cursor', 'next'], ['base', 'list'], ['base', 'get', '--base-id', 'base'],
    ['table', 'get', '--base-id', 'base'], ['table', 'list', '--base-id', 'base'], ['field', 'get', ...scope],
    ['record', 'list', ...scope, '--all'], ['record', 'query', ...scope, '--cursor=next', '--limit', '20'],
    ['record', 'get', ...scope, '--record-ids', 'record'], ['record', 'stats', ...scope, '--stats', '[]'],
    ['record', 'group-stats', ...scope, '--stats', '[]'], ['psql', '-d', 'base', '-c', 'SELECT * FROM sales'],
    ['psql', '--database=base', '-l'], ['psql', '-d', 'base', '-t', 'table', '--all-properties'],
  ]
  for (const args of reads) {
    assert.equal(isScheduledDingTalkReadOnly(['aitable', ...args]), true, args.join(' '))
    assert.equal(evaluateDingTalkCommand(['aitable', ...args]), undefined)
  }
  for (const args of [
    ['base', 'search', '--query', 'Sales', '--profile', 'other'], ['base', 'search', '--query', 'Sales', '--query=Other'],
    ['record', 'query', '--base-id', 'base'], ['record', 'query', ...scope, '--unknown'], ['record', 'update', ...scope],
    ['field', 'delete', ...scope], ['psql', '-d', 'base', '--database', 'other', '-l'],
    ['psql', '-d', 'base', '-c', 'DELETE FROM sales'], ['psql', '-d', 'base', '-l', '-t', 'table'],
  ]) assert.equal(isScheduledDingTalkReadOnly(['aitable', ...args]), false, args.join(' '))
})

async function fixture(removeDirectory?: ConstructorParameters<typeof DingTalkWorkspaceStore>[2]) {
  const base = process.env.CSEP_TEST_TEMP ?? tmpdir()
  await mkdir(base, { recursive: true })
  const root = await mkdtemp(join(base, 'dingtalk-'))
  const encrypted = new ConnectorStore(root, { available: () => true, encrypt: value => Buffer.from(value).toString('base64'), decrypt: value => Buffer.from(value, 'base64').toString() }, 'dingtalk-workspace')
  const store = new DingTalkWorkspaceStore(root, encrypted, removeDirectory)
  let scope: TaskOwnerScope | null = owner
  let release!: () => void
  let loginCount = 0
  let readonlyStatus: ConnectorCommandResult = { text: '{"authenticated":false}', isError: false }
  let loginFailure: ConnectorCommandResult | undefined
  let authenticationFailed = false
  let submissionUncertain = false
  const calls: Parameters<DingTalkRunner>[0][] = []
  const runner: DingTalkRunner = async options => {
    calls.push(options)
    if (options.args[0] === 'auth' && options.args[1] === 'login') {
      loginCount++
      await writeFile(join(options.directory, 'account.json'), 'private-account-fixture')
      options.onOutput?.('https://login.dingtalk.com/oauth2/auth?client_id=official&redirect_uri=http%3A%2F%2F127.0.0.1%3A1234%2Fcallback\n')
      await new Promise<void>(resolve => {
        release = resolve
        options.signal.addEventListener('abort', () => resolve(), { once: true })
      })
      return loginFailure ?? { text: '{}', isError: options.signal.aborted }
    }
    if (options.args.includes('--readonly')) return readonlyStatus
    if (options.args[0] === 'auth') return { text: '{"authenticated":true}', isError: false }
    if (authenticationFailed) return { text: '{"error":{"category":"authentication"}}', isError: true }
    assert.equal(await readFile(join(options.directory, 'account.json'), 'utf8'), 'private-account-fixture')
    if (options.args[0] === 'chat' && options.args[1] === '+messages-send' && submissionUncertain) {
      return { text: 'Timed out', isError: true, executionUncertain: true }
    }
    if (options.args[0] === 'chat' && options.args[1] === '+dm') {
      return { text: '{"data":{"openTaskId":"outgoing"}}', isError: false }
    }
    return { text: '{"items":[],"nextCursor":"next-page"}', isError: false }
  }
  const legacy: ConnectorRuntimePort = { state: async () => ({ id: 'dingtalk', status: 'connected' }), connect: async () => {}, disconnect: async () => {}, binding: async () => undefined, cancel: () => {} }
  const require = createRequire(import.meta.url)
  const createRuntime = (workspaceStore = store) => new DingTalkWorkspaceRuntime({ store: workspaceStore, legacy, binary: 'fixture',
    skillsArchive: require.resolve('dingtalk-workspace-cli/assets/dws-skills.zip'),
    currentScope: () => scope, open: async url => { assert.equal(new URL(url).hostname, 'login.dingtalk.com') }, runner })
  const runtime = createRuntime()
  const finish = async (): Promise<void> => {
    release()
    for (let i = 0; i < 100 && (await runtime.state(owner)).status === 'authorizing'; i++) await new Promise(resolve => setTimeout(resolve, 5))
  }
  return { root, store, encrypted, runtime, calls, finish, createRuntime, get loginCount() { return loginCount }, set scope(value: TaskOwnerScope | null) { scope = value },
    set readonlyStatus(value: ConnectorCommandResult) { readonlyStatus = value }, set loginFailure(value: ConnectorCommandResult | undefined) { loginFailure = value },
    set authenticationFailed(value: boolean) { authenticationFailed = value }, set submissionUncertain(value: boolean) { submissionUncertain = value } }
}

test('scheduled DingTalk uses only the current profile and rechecks its saved authorization on the same plan', async t => {
  const installed = await fixture()
  const development = await fixture()
  for (const profile of [installed, development]) t.after(async () => {
    profile.runtime.cancel()
    await rm(profile.root, { recursive: true, force: true })
  })
  await installed.runtime.connect(owner)
  await installed.finish()
  assert.ok(await installed.runtime.localAuthorization(owner))
  const managed = new ManagedConnector(development.runtime, { ensure: async () => {} }, () => owner)
  const registry = new ConnectorRegistry(Object.fromEntries(connectorIdSchema.options.map(id => [id, async (): Promise<ConnectorRuntimePort> => {
    if (id === 'dingtalk') return managed
    throw new Error('unavailable in test')
  }])) as Record<ConnectorId, () => Promise<ConnectorRuntimePort>>)
  let now = 1000
  let plans = 0
  const service = new ScheduledTaskService({ scope: { currentScope: () => owner }, repository: new ScheduledTaskStore(development.root),
    isolatedDevelopmentProfile: true, now: () => now, employee: async () => ({ name: 'Test' }), planner: async () => assert.fail(),
    connectorSnapshot: (scope, dir) => registry.scheduledCatalog(scope, dir),
    arrangementPlanner: async () => {
      plans++
      return { status: 'ready', kind: 'arrangement', title: '发送消息', intentAnalysis: null, requiredConnectors: ['dingtalk'], nodes: [{
        id: 'send', subscriptionId: 'sub', modelId: 'model', title: '发送', objective: '发送消息', instruction: '通过钉钉发送并核验。',
        expectedOutput: '发送状态', dependsOn: [], deliverables: [], requiresUserConfirmation: false, skillIds: [],
      }] }
    },
    runner: { async prepare() { assert.fail() }, async launch() { assert.fail() }, async inspect() { return { state: 'missing' } }, async cancel() {} },
  })
  t.after(() => { service.stop(); registry.cancel() })
  const input = { mode: 'auto', name: '测试', goal: '在指定时间通过钉钉向用户发送消息。', subscriptionId: 'sub', modelId: 'model',
    workDir: development.root, scheduledAt: 2000, timezone: 'Asia/Shanghai', permissions: { preset: 'workspace-edit', approvalMode: 'confirm-each' } } as const
  const created = await service.create('profile-check', input)
  const planned = await service.plan(created.id, created.revision)
  const confirm = () => service.confirm(planned.id, planned.revision)
  await assert.rejects(confirm(), { code: 'INVALID_STATE', message: /开发版与安装版的授权相互独立.*「连接器」中连接钉钉.*返回任务重新确认/ })
  assert.equal(development.loginCount, 0)
  now = 2001
  await assert.rejects(confirm(), { code: 'INVALID_STATE', message: /钉钉授权.*时间已过.*未来时间/ })
  assert.equal((await service.list()).definitions[0]?.enabled, false)
  await development.runtime.connect(owner)
  await development.finish()
  await assert.rejects(confirm(), { code: 'INVALID_ARGUMENT', message: /计划时间已过/ })
  const edited = await service.edit(planned.id, planned.revision, { ...input, scheduledAt: 3000 })
  const enabled = await service.confirm(edited.id, edited.revision)
  assert.equal(enabled.nextRunAt, 3000)
  assert.equal(plans, 1)
  const entry = enabled.connectorCatalog?.connectors.find(item => item.id === 'dingtalk')
  assert.equal(entry?.revision, (await development.store.read(owner))?.revision)
  assert.notEqual(entry?.revision, (await installed.store.read(owner))?.revision)
  assert.ok(entry?.tools.some(tool => tool.name === 'dingtalk_execute'))
})

test('DWS authorization failures retain the failing step through the managed connector without leaking diagnostics', async t => {
  const hidden = 'private-diagnostic-fixture'
  const loginError = (message: string): ConnectorCommandResult => ({
    isError: true, text: `浏览器登录提示 ${hidden}\n${JSON.stringify({ error: { category: 'auth', message } }, null, 2)}\n`,
  })
  const cases: { reason: string; notice: RegExp; login?: ConnectorCommandResult; status?: ConnectorCommandResult; saveFails?: boolean; browserFails?: boolean; noUrl?: boolean }[] = [
    { reason: 'browser', notice: /无法打开钉钉授权页/, browserFails: true },
    { reason: 'missing-url', notice: /未生成授权地址/, noUrl: true },
    { reason: 'invalid-url', notice: /无效的授权地址/ },
    { reason: 'login-exit', notice: /登录组件返回失败/, login: loginError(hidden) },
    { reason: 'login-timeout', notice: /浏览器授权已超时/, login: loginError('dingtalk login failed: 授权超时（5分钟），请重试') },
    { reason: 'cli-save', notice: /登录组件未能保存登录凭据/, login: loginError(`dingtalk login failed: 保存 token 失败: ${hidden}`) },
    { reason: 'token-exchange', notice: /未能用授权码换取登录凭据/, login: loginError(`dingtalk login failed: 换取 token 失败: ${hidden}`) },
    { reason: 'status-command', notice: /未能完成状态查询/, status: { isError: true, text: hidden } },
    { reason: 'status-interrupted', notice: /登录状态查询已中止/, status: { isError: true, text: hidden, executionUncertain: true } },
    { reason: 'status-invalid', notice: /登录状态格式无效/, status: { isError: false, text: hidden } },
    { reason: 'status-logged-out', notice: /返回「未登录」/, status: { isError: false, text: '{"authenticated":false}' } },
    { reason: 'status-key-mismatch', notice: /与本机密钥不匹配/, status: { isError: false, text: '{"authenticated":false,"reason":"ciphertext_key_mismatch"}' } },
    { reason: 'save', notice: /元机 AI 无法保存连接记录/, saveFails: true },
  ]
  for (const scenario of cases) await t.test(scenario.reason, async t => {
    const { root } = await fixture()
    const storage = new ConnectorStore(root, { available: () => true, encrypt: value => {
      if (scenario.saveFails && value !== 'null') throw new Error(hidden)
      return Buffer.from(value).toString('base64')
    }, decrypt: value => Buffer.from(value, 'base64').toString() }, 'dingtalk-workspace')
    const store = new DingTalkWorkspaceStore(root, storage)
    const legacy: ConnectorRuntimePort = { state: async () => ({ id: 'dingtalk', status: 'disconnected' }),
      connect: async () => {}, disconnect: async () => {}, binding: async () => undefined, cancel: () => {} }
    const runtime = new DingTalkWorkspaceRuntime({ store, legacy, binary: 'fixture', skillsArchive: '', currentScope: () => owner,
      open: async () => { assert.notEqual(scenario.reason, 'invalid-url'); if (scenario.browserFails) throw new Error(hidden) },
      runner: async options => {
        if (options.args.includes('--readonly')) return { text: '{"authenticated":false}', isError: false }
        if (options.args[1] === 'login') {
          if (!scenario.noUrl) {
            const uri = new URL('/oauth2/auth', 'https://login.dingtalk.com')
            uri.searchParams.set('redirect_uri', 'http://127.0.0.1:1234/callback')
            if (scenario.reason === 'invalid-url') uri.searchParams.set('redirect_uri', 'invalid-callback')
            options.onOutput?.(`${uri.href}\n`)
          }
          return scenario.login ?? { text: '{}', isError: false }
        }
        return scenario.status ?? { text: '{"authenticated":true}', isError: false }
      },
    })
    const managed = new ManagedConnector(runtime, { ensure: async () => {} }, () => owner)
    const logs: LogRecord[] = []
    t.after(addLogSink(record => { if (record.scope === 'dingtalk-workspace') logs.push(record) }))
    t.after(() => managed.cancel())
    await managed.connect(owner)
    let state = await managed.state(owner)
    for (let i = 0; i < 100 && state.status !== 'error'; i++) {
      await new Promise(resolve => setTimeout(resolve, 10))
      state = await managed.state(owner)
    }
    assert.equal(state.status, 'error')
    assert.match(state.error ?? '', scenario.notice)
    assert.doesNotMatch(JSON.stringify({ state, logs }), /private-diagnostic-fixture/)
    assert.deepEqual(logs.map(record => record.fields), [{ failure: scenario.reason }])
    assert.equal(await store.read(owner), undefined)
    assert.equal(await managed.binding(owner), undefined)
  })
})

test('DWS login is private, complete tools survive transient directories, and disconnect invalidates bindings', async () => {
  const f = await fixture()
  assert.equal((await f.runtime.state(owner)).coverage, 'documents')
  await f.runtime.connect(owner)
  await f.runtime.connect(owner)
  assert.equal(f.loginCount, 1)
  assert.equal((await f.runtime.state(owner)).status, 'authorizing')
  await f.finish()
  assert.equal((await f.runtime.state(owner)).coverage, 'workspace')
  const binding = await f.runtime.binding(owner)
  assert.ok(binding?.commands?.[0])
  assert.equal((await f.store.read(other)), undefined)
  const result = await binding.commands[0].execute(['calendar', 'list', '--format', 'json'], f.root)
  assert.equal(result.isError, false)
  assert.match(result.text, /nextCursor/)
  assert.deepEqual(f.calls.at(-1)?.args, ['calendar', 'list', '--format', 'json', '--yes'])
  const reference = await binding.commands[0].reference('SKILL.md')
  assert.match(reference, /[Dd][Ww][Ss]/)
  await assert.rejects(binding.commands[0].schema('profile list'), /profile/)
  assert.equal((await f.runtime.state(owner)).status, 'connected')
  const callsBeforeSend = f.calls.length
  const submitted = await binding.commands[0].execute(['chat', '+dm', '--to', 'Example', '--content', 'test'], f.root)
  assert.deepEqual(submitted, { text: '{"data":{"openTaskId":"outgoing"}}', isError: false })
  assert.equal(f.calls.length, callsBeforeSend + 1)
  await assert.rejects(binding.commands[0].reference('references/../../secret.md'))
  const scopeRoot = join(f.root, 'task-data', 'v3', 'ZQ', 'YQ', 'connectors')
  assert.deepEqual(await readdir(join(scopeRoot, 'dws-runtime')), [])
  assert.doesNotMatch(await readFile(join(scopeRoot, 'dingtalk-workspace.json'), 'utf8'), /private-account-fixture/)
  await f.runtime.disconnect(owner)
  assert.equal(await f.store.read(owner), undefined)
  assert.equal((await binding.commands[0].execute(['todo', 'list'], f.root)).isError, true)
  await assert.rejects(binding.commands[0].reference('SKILL.md'))
  assert.deepEqual(f.calls.at(-1)?.args, ['auth', 'reset', '--yes', '--format', 'json'])
  f.runtime.cancel()
})

test('DWS keeps a committed login and command result when post-run cleanup fails, but blocks new calls while residue is locked', async t => {
  const blocked = Object.assign(new Error('private-cleanup-path'), { code: 'EBUSY' })
  let failAfterRun = true
  let failBeforeRun = false
  const f = await fixture(async (path, options) => {
    assert.equal(options.maxRetries, 3)
    assert.equal(options.retryDelay, 100)
    if (basename(path).startsWith('run-') ? failAfterRun : failBeforeRun) throw blocked
    await rm(path, options)
  })
  t.after(() => f.runtime.cancel())
  const logs: LogRecord[] = []
  t.after(addLogSink(record => { if (record.scope === 'dingtalk-scratch') logs.push(record) }))

  await f.runtime.connect(owner)
  await f.finish()
  assert.equal((await f.runtime.state(owner)).status, 'connected')
  assert.ok(await f.store.read(owner))
  const commands = (await f.runtime.binding(owner))?.commands?.[0]
  assert.ok(commands)

  failBeforeRun = true
  const before = f.calls.length
  const skipped = await commands.execute(['chat', '+dm', '--to', 'Example', '--content', 'test'], f.root)
  assert.equal(skipped.notExecuted, true)
  assert.equal(skipped.executionUncertain, undefined)
  assert.match(skipped.text, /临时目录/)
  assert.equal(f.calls.length, before)
  assert.equal((await f.runtime.state(owner)).status, 'connected')

  failBeforeRun = false
  const sent = await commands.execute(['chat', '+dm', '--to', 'Example', '--content', 'test'], f.root)
  assert.deepEqual(sent, { text: '{"data":{"openTaskId":"outgoing"}}', isError: false })
  assert.equal(f.calls.length, before + 1)
  failAfterRun = false
  assert.equal((await commands.execute(['calendar', 'list'], f.root)).isError, false)
  assert.deepEqual(await readdir(join(f.root, 'task-data', 'v3', 'ZQ', 'YQ', 'connectors', 'dws-runtime')), [])
  assert.deepEqual(logs.map(record => record.fields), [
    { phase: 'after-run', code: 'EBUSY' }, { phase: 'before-run', code: 'EBUSY' }, { phase: 'after-run', code: 'EBUSY' },
  ])
  assert.doesNotMatch(JSON.stringify(logs), /private-cleanup-path/)

  const saved = await f.store.read(owner)
  const loginCount = f.loginCount
  failBeforeRun = true
  await assert.rejects(f.runtime.connect(owner), /临时目录.*授权未启动/)
  assert.equal(f.loginCount, loginCount)
  assert.deepEqual(await f.store.read(owner), saved)
  assert.equal((await f.runtime.state(owner)).status, 'connected')
  const recovered = (await f.runtime.binding(owner))?.commands?.[0]
  assert.ok(recovered)
  failBeforeRun = false
  assert.equal((await recovered.execute(['calendar', 'list'], f.root)).isError, false)
})

test('DWS cleanup failure does not replace the original failure or create a saved connection', async () => {
  const failure = new Error('fixture operation failed')
  const f = await fixture(async (path, options) => {
    if (basename(path).startsWith('run-')) throw Object.assign(new Error('cleanup blocked'), { code: 'EPERM' })
    await rm(path, options)
  })
  await assert.rejects(f.store.run(owner, () => true, async () => { throw failure }), error => error === failure)
  assert.equal(await f.store.read(owner), undefined)
})

test('DWS replaces only an unreadable Windows keychain after confirmed login and reuses it after restart', { skip: process.platform !== 'win32' }, async t => {
  const f = await fixture()
  t.after(() => f.runtime.cancel())
  await f.runtime.connect(owner)
  await f.finish()
  const previous = await f.store.read(owner)
  assert.ok(previous)
  assert.equal(previous.keychainGeneration, undefined)
  const legacyPath = f.calls.at(-1)?.keychainDirectory
  assert.equal(legacyPath, f.calls[0].keychainDirectory)
  assert.equal(basename(legacyPath!), 'dws-keychain')

  f.readonlyStatus = { text: '{"authenticated":false,"reason":"local_state_unreadable"}', isError: false }
  f.loginFailure = { text: '{"error":{"message":"dingtalk login failed: 保存 token 失败"}}', isError: true }
  await f.runtime.connect(owner)
  await f.finish()
  assert.equal((await f.runtime.state(owner)).status, 'error')
  assert.deepEqual(await f.store.read(owner), previous)
  assert.notEqual(f.calls.at(-1)?.keychainDirectory, legacyPath)

  f.loginFailure = undefined
  await f.runtime.connect(owner)
  await f.finish()
  assert.equal((await f.runtime.state(owner)).status, 'connected')
  const record = await f.store.read(owner)
  assert.ok(record?.keychainGeneration)
  const freshPath = f.calls.at(-1)!.keychainDirectory
  assert.equal(basename(freshPath), `dws-keychain-${record.keychainGeneration}`)
  assert.equal(f.calls.at(-2)?.keychainDirectory, freshPath)
  assert.equal(f.calls.at(-3)?.keychainDirectory, legacyPath)

  f.runtime.cancel()
  const restarted = f.createRuntime(new DingTalkWorkspaceStore(f.root, f.encrypted))
  t.after(() => restarted.cancel())
  const binding = (await restarted.binding(owner))?.commands?.[0]
  assert.ok(binding)
  assert.equal((await binding.execute(['calendar', 'list'], f.root)).isError, false)
  assert.equal(f.calls.at(-1)?.keychainDirectory, freshPath)
  await restarted.disconnect(owner)
  assert.equal(f.calls.at(-1)?.keychainDirectory, freshPath)
})

test('signout and cancelled OAuth cannot save old credentials after the same member returns', async () => {
  const f = await fixture()
  await f.runtime.connect(owner)
  f.scope = null
  f.runtime.cancel()
  f.scope = owner
  await f.finish()
  assert.equal(await f.store.read(owner), undefined)
  assert.equal(await f.runtime.binding(owner), undefined)
})

test('scheduled table writes bind the base and table without guessing missing or conflicting IDs', () => {
  for (const action of ['create', 'update', 'delete']) {
    const describe = (...flags: string[]) => describeScheduledDingTalkOperation(['aitable', 'record', action, ...flags]).target
    assert.equal(describe('--base-id', 'base', '--table-id=table'), 'base/table')
    assert.equal(describe('--table-id=table'), undefined)
    assert.equal(describe('--base-id=a', '--base-id=b', '--table-id=table'), undefined)
  }
})

test('scheduled DingTalk sends independently across occurrences and deduplicates equivalent direct-ID sends within one', async t => {
  const f = await fixture(); t.after(() => f.runtime.cancel())
  await f.runtime.connect(owner)
  await f.finish()
  const command = (await f.runtime.binding(owner))!.commands![0]!
  const groupSend = ['chat', '+messages-send', '--as', 'user', '--group', 'cidExample==', '--text', 'Daily report']
  const personSend = ['chat', '+messages-send', '--open-dingtalk-id', 'exampleId', '--text', 'Daily report']
  const equivalentGroup = ['chat', '+messages-send', '--text=Daily report', '--chat-id=cidExample==', '--identity=user', '--msg-type=text']
  for (const args of [
    ['chat', '+dm', '--to', 'Example', '--content', 'Daily report'],
    ['chat', '+messages-send', '--chat-query', 'Example', '--text', 'Daily report'],
    ['chat', '+messages-send', '--group', 'cidExample==', '--file', 'report.txt'],
    [...groupSend, '--open-dingtalk-id', 'exampleId'], [...groupSend, '--at-all'],
  ]) assert.equal(command.scheduledOperation!(args)?.replayIdentity, undefined)
  assert.notDeepEqual(describeScheduledDingTalkOperation(groupSend, 'another-binding').replayIdentity, command.scheduledOperation!(groupSend)?.replayIdentity)

  const input = { goal: 'Send scheduled message' } as ScheduledOccurrence['input']
  const definition = { id: 'schedule', revision: 1, pausedAt: null, input } as ScheduledDefinition
  const snapshot: ScheduledSnapshot = { definitions: [definition], occurrences: [] }
  const repository: ScheduledRepository = {
    async read() { return structuredClone(snapshot) },
    async update(_scope, mutate) { return mutate(snapshot) },
  }
  const operations = new ScheduledOperations(repository, () => owner)
  const submit = (id: string, args: string[]) => {
    const run = { id, definitionId: definition.id, taskId: id, revision: 1, input, status: 'running', stopReason: null } as ScheduledOccurrence
    if (!snapshot.occurrences.some(item => item.id === id)) snapshot.occurrences.push(run)
    const bound = operations.bind(owner, { definitionId: definition.id, occurrenceId: id }, id, `${id}:1`)
    return bound.submit('dingtalk_execute', command.scheduledOperation!(args)!, undefined, () => command.execute(args, f.root, undefined, true))
  }
  const before = f.calls.length
  f.submissionUncertain = true
  assert.equal((await submit('first-group', groupSend)).executionUncertain, true)
  assert.equal((await submit('first-person', personSend)).executionUncertain, true)
  assert.equal((await submit('first-group', equivalentGroup)).executionUncertain, true)
  assert.equal(f.calls.length, before + 2)
  f.submissionUncertain = false
  assert.equal((await submit('repeat-group', equivalentGroup)).isError, false)
  assert.equal((await submit('repeat-group', groupSend)).isError, false)
  assert.equal((await submit('repeat-person', personSend)).isError, false)
  assert.equal(f.calls.length, before + 4)
  assert.equal(snapshot.occurrences.at(-1)?.operations?.[0]?.status, 'succeeded')
  assert.equal((await submit('another-group', groupSend.map(arg => arg === 'cidExample==' ? 'cidOther==' : arg))).isError, false)
  const newBody = [...personSend.slice(0, -1), 'Updated report']
  assert.equal((await submit('another-body', newBody)).isError, false)
  assert.equal((await submit('known-success', newBody)).isError, false)
  assert.equal(f.calls.length, before + 7)
})

test('only scheduled local file sends attach workspace evidence; a missing file does not affect connector invocation', async t => {
  const f = await fixture(); t.after(() => f.runtime.cancel())
  await f.runtime.connect(owner)
  await f.finish()
  const command = (await f.runtime.binding(owner))!.commands![0]
  const local = 'report.md'
  const report = 'Daily report'
  await writeFile(join(f.root, local), report)
  const args = ['chat', '+messages-send', '--as', 'user', '--open-dingtalk-id', 'recipient', '--msg-type', 'file', '--file']
  assert.equal((await command.execute([...args, local], f.root)).scheduledAttachmentSha256, undefined)
  assert.equal((await command.execute([...args, local], f.root, undefined, true)).scheduledAttachmentSha256, createHash('sha256').update(report).digest('hex'))
  const before = f.calls.length
  assert.equal((await command.execute([...args, 'missing.md'], f.root, undefined, true)).scheduledAttachmentSha256, undefined)
  assert.equal((await command.execute([...args, '../outside.md'], f.root, undefined, true)).scheduledAttachmentSha256, undefined)
  assert.equal(f.calls.length, before + 2)
})

test('DWS argv cannot select other credentials, launch a shell, or alter client runtime', () => {
  for (const format of [['--format', 'json'], ['--format=json'], ['--format', 'json', '--format=json']]) {
    assert.deepEqual(validateDingTalkArgs(['contact', 'user', 'get-self', ...format]), ['contact', 'user', 'get-self', '--format', 'json', '--yes'])
  }
  for (const format of [['--format', 'text'], ['--format'], ['--format=table']]) assert.throws(() => validateDingTalkArgs(['contact', 'list', ...format]))
  for (const args of [
    ['auth', 'export'], ['profile', 'switch', 'someone'], ['skill', 'install', 'x'],
    ['doc', 'read', '--profile=other'], ['doc', 'read', '--client-secret', 'x'],
    ['chat', 'send', '--token', 'x'], ['doc', 'read', '--debug'], ['doc', 'read', '--yes'],
    ['dev', 'credentials', 'get'], ['event', 'consume'], ['doc', 'read', '--', 'x'],
  ]) assert.throws(() => validateDingTalkArgs(args), args.join(' '))
  assert.deepEqual(validateDingTalkArgs(['chat', '+messages-send', '--text', 'line one\nline two; $(literal)']), ['chat', '+messages-send', '--text', 'line one\nline two; $(literal)', '--format', 'json', '--yes'])
})

test('native process runner isolates keychains, bounds timeouts, and redacts secrets', async () => {
  const f = await fixture()
  const result = await runDingTalk({ binary: process.execPath, directory: f.root, keychainDirectory: join(f.root, 'keychain'), cwd: f.root,
    args: ['-e', 'process.stdout.write(JSON.stringify({config:process.env.DWS_CONFIG_DIR,keychain:process.env.DWS_KEYCHAIN_DIR,secret:"credential-test",text:"中文"}))'], signal: new AbortController().signal })
  assert.equal(result.isError, false)
  const value = JSON.parse(result.text)
  assert.equal(value.config, f.root)
  assert.equal(value.keychain, join(f.root, 'keychain'))
  assert.equal(value.text, '中文')
  assert.doesNotMatch(result.text, /credential-test/)
  const timeout = await runDingTalk({ binary: process.execPath, directory: f.root, keychainDirectory: f.root, cwd: f.root,
    args: ['-e', 'setTimeout(()=>{},10000)'], signal: new AbortController().signal, timeoutMs: 30 })
  assert.equal(timeout.executionUncertain, true)
})

test('authentication rejection invalidates all old tool bindings and requests reconnect', async () => {
  const f = await fixture()
  await f.runtime.connect(owner)
  await f.finish()
  const binding = await f.runtime.binding(owner)
  f.authenticationFailed = true
  assert.equal((await binding!.commands![0].execute(['todo', 'list'], f.root)).isError, true)
  assert.equal((await f.runtime.state(owner)).status, 'error')
  assert.equal(await f.runtime.binding(owner), undefined)
  const count = f.calls.length
  await binding!.commands![0].execute(['todo', 'list'], f.root)
  assert.equal(f.calls.length, count)
  f.runtime.cancel()
})

test('native runtime is copied independently and a modified cache cannot replace bundled code', async () => {
  const f = await fixture()
  const source = join(f.root, 'source.exe')
  await writeFile(source, 'bundled-code')
  const binary = await prepareDingTalkBinary(source, join(f.root, 'runtime'))
  assert.notEqual(source, binary)
  assert.equal(await readFile(binary, 'utf8'), 'bundled-code')
  await writeFile(binary, 'modified-code')
  assert.equal(await prepareDingTalkBinary(source, join(f.root, 'runtime')), binary)
  assert.equal(await readFile(binary, 'utf8'), 'bundled-code')
})
