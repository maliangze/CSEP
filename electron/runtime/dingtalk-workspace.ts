import { createHash, randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { unzipSync, strFromU8 } from 'fflate'
import { z } from 'zod'
import type { ConnectorState } from '../../src/shared/connectors'
import { scheduledDingTalkAttachmentPath } from '../../src/shared/scheduled-delivery-evidence'
import { DingTalkScratchCleanupError, type DingTalkWorkspaceStore } from '../data/dingtalk-workspace-store'
import { connectorStorageMessage } from '../errors/connector-storage-error'
import type { TaskOwnerScope } from '../data/scope-path'
import { ConnectorInputError, type ConnectorBinding, type ConnectorRuntimePort, type ConnectorCommandResult, type ConnectorCommandBinding } from '../domain/connectors'
import { logger } from '../common/logger'
import { runDingTalk, validateDingTalkArgs, evaluateDingTalkCommand, isScheduledDingTalkReadOnly, scheduledDingTalkQueryAction, scheduledDingTalkQueryComplete, describeScheduledDingTalkOperation, dingTalkFailureReason, dingTalkSchemaArgs, DINGTALK_PRODUCTS, type DingTalkRunner } from './dingtalk-command'

const key = (scope: TaskOwnerScope): string => JSON.stringify([scope.enterpriseId, scope.memberId])
const commandDefinition = { id: 'dingtalk', name: '钉钉', instructions: {
  reference: 'Read official DingTalk DWS instructions. Start with SKILL.md, then relevant references/*.md. Use dingtalk_execute instead of bash. Do not guess commands or IDs; follow business confirmation rules.',
  schema: 'Read the official compact DWS schema for a product or exact leaf command path, e.g. calendar or calendar event create. This returns command contracts, not business data or account status. The client supplies the bound account; do not call profile or auth commands.',
  execute: 'Execute a DingTalk business command as the connected user. args is argv without dws. Read relevant reference and leaf schema first. Client manages identity, format and yes flags. Execute ordinary work within the connected account without asking again in chat. For a simple message to a unique person or group, call chat +dm --to NAME --content TEXT or chat +send-to-group --group NAME --content TEXT directly. Clarify ambiguous recipients before sending. Never automatically retry uncertain writes. Obtain explicit approval for batch/permanent PAT grants including scope, grant type and expiry. Preserve pagination and partial failures; verify writes with one read.',
  } } as const
const log = logger.child('dingtalk-workspace')
const authorizationErrors = {
  prepare: '无法准备钉钉授权，请检查客户端本地数据目录和系统安全存储。',
  'scratch-cleanup': '无法清理上次运行的钉钉临时目录，本次授权未启动。请重启客户端后重试。',
  'invalid-url': '钉钉登录组件返回了无效的授权地址，请重新连接。',
  'missing-url': '钉钉登录组件未生成授权地址，请重新连接。',
  browser: '无法打开钉钉授权页，请检查 Windows 默认浏览器设置后重试。',
  'login-start': '无法启动钉钉登录组件，请检查客户端组件是否完整。',
  'login-exit': '钉钉登录组件返回失败，请检查浏览器授权页的提示后重试。',
  'login-interrupted': '钉钉登录组件已中止或未在规定时间内完成，请重新连接。',
  'login-timeout': '钉钉浏览器授权已超时，请重新连接。',
  'missing-code': '钉钉登录组件没有收到授权码，请重新连接。',
  'token-exchange': '钉钉登录组件未能用授权码换取登录凭据，请检查网络后重试。',
  'org-access': '当前组织未向该账号或当前连接渠道开放钉钉 CLI 数据访问权限，请联系组织管理员。',
  'cli-save': '钉钉登录组件未能保存登录凭据，请检查系统安全存储后重试。',
  'status-command': '无法查询钉钉登录状态：登录组件未能完成状态查询，请重试连接。',
  'status-interrupted': '钉钉登录状态查询已中止或未在规定时间内完成，请重试连接。',
  'status-invalid': '钉钉登录组件返回的登录状态格式无效，请重试连接。',
  'status-logged-out': '钉钉登录组件返回「未登录」，元机 AI 未建立连接，请重新授权。',
  'status-unconfirmed': '钉钉登录组件无法确认本地登录状态，请重新连接。',
  'status-key-mismatch': '钉钉已保存的登录凭据与本机密钥不匹配，无法确认登录状态。',
  'status-key-missing': '钉钉本地登录密钥缺失，无法读取已保存的登录凭据。',
  'status-storage': '钉钉登录组件无法读取本地登录凭据，请检查系统安全存储后重试。',
  'status-refresh': '钉钉登录组件无法刷新登录凭据，请重新授权。',
  save: '钉钉登录状态已确认，但元机 AI 无法保存连接记录，请检查客户端本地数据目录和系统安全存储。',
} as const
type AuthorizationFailure = keyof typeof authorizationErrors

class DingTalkAuthorizationError extends ConnectorInputError {
  constructor(readonly reason: AuthorizationFailure) { super(authorizationErrors[reason]) }
}

const loginErrorSchema = z.object({ error: z.object({ message: z.string() }) })
const loginStatusSchema = z.object({ authenticated: z.boolean(), reason: z.string().optional() })

function readJson(text: string): unknown {
  try { return JSON.parse(text) as unknown } catch { return undefined }
}

function loginFailure(result: ConnectorCommandResult): AuthorizationFailure {
  if (result.executionUncertain) return 'login-interrupted'
  // DWS prints login instructions to stderr before its final JSON error object.
  const error = loginErrorSchema.safeParse(readJson(result.text.slice(result.text.lastIndexOf('\n{') + 1)))
  if (!error.success) return 'login-exit'
  const message = error.data.error.message
  // DWS wraps these failures under the same auth category. Match only known messages;
  // never put arbitrary CLI output, URLs or exception details in the card or log.
  if (/^dingtalk login failed: (?:保存 token 失败|failed to save token)(?:[:：]|$)/i.test(message) || /^failed to persist auth token:/i.test(message)) return 'cli-save'
  if (/^dingtalk login failed: (?:换取 token 失败|failed to exchange token)(?:[:：]|$)/i.test(message)) return 'token-exchange'
  if (/^dingtalk login failed: (?:授权超时（5分钟），请重试|操作超时，请重新登录|context deadline exceeded)$/i.test(message)) return 'login-timeout'
  if (message === 'dingtalk login failed: 回调中未收到授权码') return 'missing-code'
  if (/^dingtalk login failed: (?:该组织尚未开启CLI数据访问权限|当前渠道未获得该组织授权|本次请求未通过企业安全认证)/.test(message)) return 'org-access'
  return 'login-exit'
}

function statusFailure(result: ConnectorCommandResult): AuthorizationFailure | undefined {
  if (result.executionUncertain) return 'status-interrupted'
  if (result.isError) return 'status-command'
  const status = loginStatusSchema.safeParse(readJson(result.text))
  if (!status.success) return 'status-invalid'
  if (status.data.authenticated) return
  switch (status.data.reason) {
    case 'ciphertext_key_mismatch': return 'status-key-mismatch'
    case 'dek_missing': return 'status-key-missing'
    case 'keychain_unavailable':
    case 'local_state_requires_repair':
    case 'local_state_unreadable': return 'status-storage'
    case 'token_refresh_failed': return 'status-refresh'
    case undefined: return 'status-logged-out'
    default: return 'status-unconfirmed'
  }
}

async function scheduledAttachmentDigest(workspace: string, path: string, signal?: AbortSignal): Promise<string | undefined> {
  try {
    const { readWorkspaceFile } = await import('../data/arrangement-delivery-files')
    const limit = AbortSignal.timeout(1000)
    const combined = signal ? AbortSignal.any([signal, limit]) : limit
    const bytes = await readWorkspaceFile(workspace, path, combined, false, 4 * 1024 * 1024)
    return createHash('sha256').update(bytes).digest('hex')
  } catch { return undefined }
}
interface Attempt { controller: AbortController; done: Promise<void>; state: ConnectorState }
export class DingTalkWorkspaceRuntime implements ConnectorRuntimePort {
  private readonly attempts = new Map<string, Attempt>()
  private readonly leases = new Map<string, AbortController>()
  private readonly versions = new Map<string, string>()
  private readonly needsReconnect = new Set<string>()
  private references?: Record<string, Uint8Array>
  constructor(private readonly options: {
    store: DingTalkWorkspaceStore
    legacy: ConnectorRuntimePort
    binary: string
    skillsArchive: string
    currentScope(): TaskOwnerScope | null
    open(url: string): Promise<void>
    runner?: DingTalkRunner
  }) {}
  private current(scope: TaskOwnerScope): boolean { const owner = this.options.currentScope(); return !!owner && key(owner) === key(scope) }
  private runner: DingTalkRunner = options => (this.options.runner ?? runDingTalk)(options)
  async state(scope: TaskOwnerScope): Promise<ConnectorState> {
    const attempt = this.attempts.get(key(scope))
    if (attempt) return attempt.state
    if (this.needsReconnect.has(key(scope))) return { id: 'dingtalk', status: 'error', coverage: 'workspace', error: '钉钉登录已失效，请重新连接。' }
    try {
      const record = await this.options.store.read(scope)
      if (record) return { id: 'dingtalk', status: 'connected', coverage: 'workspace', connectedAt: record.connectedAt }
      const legacy = await this.options.legacy.state(scope)
      return { ...legacy, coverage: 'documents' }
    } catch (error) { return { id: 'dingtalk', status: 'error', error: connectorStorageMessage(error, '无法读取本地钉钉授权。') } }
  }
  async connect(scope: TaskOwnerScope): Promise<void> {
    if (!this.current(scope)) throw new Error('DingTalk account changed.')
    if (this.attempts.get(key(scope))?.state.status === 'authorizing') return
    const controller = new AbortController()
    const previousVersion = this.versions.get(key(scope))
    this.options.legacy.cancel()
    this.leases.get(key(scope))?.abort()
    this.leases.delete(key(scope))
    this.versions.set(key(scope), randomUUID())
    const attempt: Attempt = { controller, done: Promise.resolve(), state: { id: 'dingtalk', status: 'authorizing', coverage: 'workspace' } }
    this.attempts.set(key(scope), attempt)
    const active = (): boolean => this.current(scope) && this.attempts.get(key(scope)) === attempt
    const valid = (): boolean => !controller.signal.aborted && active() && attempt.state.status === 'authorizing'
    let stage: AuthorizationFailure = 'prepare'
    let started = false
    let resolveStart!: () => void
    let rejectStart!: (error: Error) => void
    const start = new Promise<void>((resolve, reject) => { resolveStart = resolve; rejectStart = reject })
    attempt.done = (async () => {
      await this.options.store.run(scope, valid, async (directory, _snapshot, keychainDirectory, freshKeychain) => {
        if (freshKeychain) {
          const probe = await this.runner({ binary: this.options.binary, directory, keychainDirectory, cwd: directory,
            args: ['auth', 'status', '--readonly', '--format', 'json'], signal: controller.signal, timeoutMs: 20000 })
          if (!valid()) throw new Error('DingTalk authorization cancelled.')
          const state = loginStatusSchema.safeParse(readJson(probe.text))
          if (!probe.isError && !probe.executionUncertain && state.success && !state.data.authenticated &&
            ['local_state_unreadable', 'ciphertext_key_mismatch', 'dek_missing'].includes(state.data.reason ?? '')) {
            // Replace only this connector's Windows credential namespace, after explicit reconnect.
            keychainDirectory = freshKeychain()
            log.info('retrying with a fresh Windows credential namespace')
          }
        }
        this.needsReconnect.delete(key(scope))
        let opened = false
        let invalidUrl = false
        let opening: Promise<void> | undefined
        stage = 'login-start'
        const login = await this.runner({ binary: this.options.binary, directory, keychainDirectory, cwd: directory,
          args: ['auth', 'login', '--no-browser', '--format', 'json'], signal: controller.signal, timeoutMs: 300000,
          onOutput: output => {
            if (opened || !valid()) return
            const match = /https:\/\/login\.dingtalk\.com\/oauth2\/auth\?[^\s<>"']+(?=\r?\n)/.exec(output)
            if (!match) return
            let url: URL
            try {
              url = new URL(match[0])
              const callback = new URL(url.searchParams.get('redirect_uri') ?? '')
              if (url.origin !== 'https://login.dingtalk.com' || callback.protocol !== 'http:' || callback.hostname !== '127.0.0.1' || callback.pathname !== '/callback') throw new Error('Unexpected callback')
            } catch {
              invalidUrl = true
              throw new DingTalkAuthorizationError('invalid-url')
            }
            opened = true
            opening = Promise.resolve().then(() => this.options.open(url.href)).catch(() => { throw new DingTalkAuthorizationError('browser') })
              .then(() => { if (!valid()) throw new Error('DingTalk authorization cancelled.'); started = true; resolveStart() })
            void opening.catch(() => controller.abort())
          },
        })
        await opening
        if (!valid()) throw new Error('DingTalk authorization cancelled.')
        if (invalidUrl) throw new DingTalkAuthorizationError('invalid-url')
        if (login.isError) throw new DingTalkAuthorizationError(loginFailure(login))
        if (!opened) throw new DingTalkAuthorizationError('missing-url')
        stage = 'status-command'
        const status = await this.runner({ binary: this.options.binary, directory, keychainDirectory, cwd: directory,
          args: ['auth', 'status', '--format', 'json'], signal: controller.signal })
        const statusError = statusFailure(status)
        if (statusError) throw new DingTalkAuthorizationError(statusError)
        stage = 'save'
        const identity = { revision: randomUUID(), connectedAt: Date.now() }
        this.versions.set(key(scope), identity.revision)
        return { result: undefined, identity }
      }, { reauthorize: true })
      if (valid()) this.attempts.delete(key(scope))
    })().catch(error => {
      if (active()) {
        const failure = error instanceof DingTalkAuthorizationError ? error.reason : error instanceof DingTalkScratchCleanupError ? 'scratch-cleanup' : stage
        log.warn('authorization failed', { failure })
        if (failure === 'scratch-cleanup') {
          // No new authorization started; expose the previous connection again.
          this.attempts.delete(key(scope))
          if (previousVersion === undefined) this.versions.delete(key(scope))
          else this.versions.set(key(scope), previousVersion)
        } else attempt.state = { id: 'dingtalk', status: 'error', error: authorizationErrors[failure] }
        if (!started) rejectStart(new DingTalkAuthorizationError(failure))
      } else if (!started) {
        rejectStart(new Error('DingTalk authorization cancelled.'))
      }
    })
    return start
  }
  async disconnect(scope: TaskOwnerScope): Promise<void> {
    const attempt = this.attempts.get(key(scope))
    this.needsReconnect.delete(key(scope))
    attempt?.controller.abort()
    this.attempts.delete(key(scope))
    this.leases.get(key(scope))?.abort()
    this.leases.delete(key(scope))
    this.versions.set(key(scope), randomUUID())
    await attempt?.done
    try {
      await this.options.store.run(scope, () => this.current(scope), async (directory, _snapshot, keychainDirectory) => {
        const reset = await this.runner({ binary: this.options.binary, directory, keychainDirectory, cwd: directory,
          args: ['auth', 'reset', '--yes', '--format', 'json'], signal: AbortSignal.timeout(20000) })
        if (reset.isError) throw new Error('无法清除钉钉系统凭据，请重新连接后再次断开。')
        return { result: undefined }
      })
    } finally {
      await this.options.store.clear(scope)
      await this.options.legacy.disconnect(scope)
    }
  }
  cancel(): void {
    for (const attempt of this.attempts.values()) attempt.controller.abort()
    for (const lease of this.leases.values()) lease.abort()
    this.attempts.clear(); this.leases.clear(); this.versions.clear()
    this.options.legacy.cancel()
  }
  async localAuthorization(scope: TaskOwnerScope): Promise<import('../domain/connectors').LocalConnectorAuthorization | undefined> {
    if (!this.current(scope)) return undefined
    const record = await this.options.store.read(scope)
    if (!record) return this.options.legacy.localAuthorization?.(scope)
    return this.current(scope) ? { revision: record.revision, command: commandDefinition } : undefined
  }
  authorizationInvalid(scope: TaskOwnerScope, revision: string, remote?: boolean): boolean {
    return remote ? this.options.legacy.authorizationInvalid?.(scope, revision) === true : this.needsReconnect.has(key(scope))
  }
  pendingRecovery(scope: TaskOwnerScope, remote?: boolean): Promise<unknown> | undefined {
    return remote ? this.options.legacy.pendingRecovery?.(scope) : undefined
  }
  async binding(scope: TaskOwnerScope): Promise<ConnectorBinding | undefined> {
    if (!this.current(scope) || this.attempts.has(key(scope)) || this.needsReconnect.has(key(scope))) return undefined
    let record
    try { record = await this.options.store.read(scope) } catch { return undefined }
    if (!record) return this.options.legacy.binding(scope)
    if (!this.versions.has(key(scope))) this.versions.set(key(scope), record.revision)
    if (this.versions.get(key(scope)) !== record.revision) return undefined
    let lease = this.leases.get(key(scope))
    if (!lease) { lease = new AbortController(); this.leases.set(key(scope), lease) }
    const signal = lease.signal
    const valid = (): boolean => !signal.aborted && this.current(scope) && this.versions.get(key(scope)) === record.revision
    const invoke = async (args: string[], cwd?: string, source?: AbortSignal): Promise<ConnectorCommandResult> => {
      const combined = source ? AbortSignal.any([signal, source]) : signal
      try {
        const result = await this.options.store.run(scope, () => valid() && !combined.aborted, async (directory, snapshot, keychainDirectory) => {
          if (snapshot?.revision !== record.revision) throw new Error('DingTalk credential snapshot changed.')
          return { result: await this.runner({ binary: this.options.binary, directory, keychainDirectory, cwd: cwd ?? directory, args, signal: combined }) }
        })
        const scheduledReason = result.isError && !result.executionUncertain ? dingTalkFailureReason(result.text) : undefined
        if (scheduledReason === 'authentication-required' && valid()) {
          this.needsReconnect.add(key(scope)); this.versions.set(key(scope), randomUUID()); this.leases.get(key(scope))?.abort()
        }
        return scheduledReason ? { ...result, scheduledReason } : result
      } catch (error) {
        if (error instanceof DingTalkScratchCleanupError) return { text: '无法清理上次运行的钉钉临时目录，本次调用未执行。请重启客户端后重试。', isError: true, notExecuted: true }
        return { text: '钉钉调用未完成，请检查连接状态；有副作用的操作请先核实结果。', isError: true, executionUncertain: true }
      }
    }
    const commands: ConnectorCommandBinding = {
        ...commandDefinition,
        reference: async path => {
          if (!valid()) throw new Error('DingTalk connection changed.')
          if (!/^(?:SKILL\.md|references\/[\w/.-]+\.md)$/.test(path) || path.split('/').some(part => part === '..')) throw new Error('Invalid DingTalk reference.')
          this.references ??= unzipSync(await readFile(this.options.skillsArchive), { filter: entry => entry.name.startsWith('mono/') && entry.name.endsWith('.md') })
          const bytes = this.references[`mono/${path}`]
          if (!bytes || bytes.length > 256000) throw new Error('DingTalk reference unavailable.')
          return strFromU8(bytes)
        },
        schema: async (path, source) => {
          if (!/^[\w+ -]{1,160}$/.test(path) || !DINGTALK_PRODUCTS.has(path.split(' ')[0])) throw new ConnectorInputError('仅支持钉钉业务命令的 Schema，不提供账号或 profile 查询。客户端使用已绑定的账号。')
          return invoke(dingTalkSchemaArgs(path), undefined, source)
        },
        evaluateCommand: evaluateDingTalkCommand,
        isScheduledReadOnly: isScheduledDingTalkReadOnly,
        scheduledQueryAction: scheduledDingTalkQueryAction,
        scheduledQueryComplete: scheduledDingTalkQueryComplete,
        scheduledOperation: args => describeScheduledDingTalkOperation(args, record.revision),
        execute: async (args, workspaceDir, source, scheduled) => {
          const argv = validateDingTalkArgs(args)
          const path = scheduled && valid() ? scheduledDingTalkAttachmentPath(args)?.replace(/^\.[\\/]/u, '') : undefined
          const before = path ? await scheduledAttachmentDigest(workspaceDir, path, source) : undefined
          const result = await invoke(argv, workspaceDir, source)
          if (!path || !before || result.isError || result.executionUncertain || result.notExecuted) return result
          const after = await scheduledAttachmentDigest(workspaceDir, path, source)
          return after === before ? { ...result, scheduledAttachmentSha256: before } : result
        },
    }
    return { revision: record.revision, servers: [], fetch, commands: [commands] }
  }
}
