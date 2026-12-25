import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import type { ConnectorState } from '../../src/shared/connectors'
import type { WecomWorkspaceStore } from '../data/wecom-workspace-store'
import { connectorStorageMessage } from '../errors/connector-storage-error'
import type { TaskOwnerScope } from '../data/scope-path'
import type { ConnectorBinding, ConnectorCommandResult, ConnectorRuntimePort, ConnectorFileReader, ConnectorWorkspaceOutput } from '../domain/connectors'
import { ConnectorInputError } from '../domain/connectors'
import { runWecom, validateWecomArgs, wecomAuthorizationUrl, wecomSchemaArgs, wecomExecutionMethod, WECOM_GROUP_SEND, wecomGroupSendInput, wecomGroupSendSchema, type WecomRunner } from './wecom-command'
import { prepareWecomFiles, publishWecomFiles } from './wecom-methods'
import type { WecomRecord } from '../data/wecom-workspace-store'
import type { WecomChannelPort } from '../domain/wecom-channel'
import { WecomSuccessPage } from './wecom-success-page'

const key = (scope: TaskOwnerScope): string => JSON.stringify([scope.enterpriseId, scope.memberId])
const frozenMethods = new Set(['message.send', 'message.aibot.send', 'mail.send'])
const commandDefinition = { id: 'wecom', name: '企业微信', instructions: {
  reference: 'Read CSEP WeCom integration instructions at SKILL.md. Authentication is managed by the client; do not use shell or auth/config commands.',
  schema: 'Inspect the pinned official WeCom CLI contracts. Use a service name or an exact dotted method. For sending as the robot to a named group, inspect csep.message.group.send (CSEP helper). Services: chat, message, identity, contact, media, mail, doc, sheet, smartsheet, smartpage, slide, calendar, meeting, todo, disk.',
  execute: 'Execute an authorized WeCom business method. Read the exact wecom_schema first. args accepts a dotted method or separate argv tokens without wecom-cli; use --json for the request object. For a group name and robot identity prefer csep.message.group.send with {"group_name":"exact name","content":"message"}. For local file fields use a file authorized in the current work. Verify sending identity and exact recipient. Never retry uncertain writes or override authentication.',
  } } as const
interface Attempt { controller: AbortController; done: Promise<void>; state: ConnectorState }
const notice = '消息读取和发送范围取决于企业策略与本次授权；伙伴消息与机器人消息身份不同。授权失效后需重新扫码。'
const guide = `WeCom CLI 1.3.4 is managed by CSEP. Never use shell or auth/config commands.
Use wecom_schema with chat, message, identity, contact, media, mail, doc, sheet, smartsheet, smartpage, slide, calendar, meeting, todo or disk. Inspect the exact method before calling wecom_execute.
Pass argv without wecom-cli. A dotted method or separate method tokens are supported; e.g. ["message.aibot.sessions.list"] or ["message","aibot","sessions","list"]. Supply a JSON object using --json; pagination uses --page-count (1-10), preserving every page and cursor.
Read only the conversations the user requested. Account authorization does not imply access to all conversations.
Before sending, verify the actual sending identity, exact recipient, content, and official method schema. Never invent IDs or switch from employee to bot identity after failure.
message aibot sends as a bot; it is NOT sending as the employee. For bot sends, identity whoami identifies the authorizer; other recipients must be matched against a fresh message aibot sessions list. No match or multiple matches requires clarification.
Use the CSEP helper csep.message.group.send when the user asks the bot to send to a named group. Example: ${JSON.stringify(wecomGroupSendSchema.execute)}. It resolves against the bot's most recent up to 20 sessions, verifies an exact unique group, then sends as the robot. It is not an official CLI method. No match, ambiguity or permission failure means no send; do not fall back to employee identity.
Preserve policy error 853006; it does not mean logout. Auth expiry 853004 requires reconnect.
Do not retry uncertain writes. Use only file fields declared by the method schema and authorized files from this work. Downloads are registered in the workspace.`

const sessionList = z.object({
  sessions: z.array(z.object({
    chat_id: z.string().min(1).max(4096).regex(/^[^\s\p{Cc}\p{Bidi_Control}]+$/u).refine(value => !value.includes('[redacted]')),
    chat_name: z.string(),
    chat_type: z.enum(['single', 'group']),
  })).max(20),
  sessions_count: z.number().int().nonnegative().optional(),
}).refine(value => value.sessions_count === undefined || value.sessions_count === value.sessions.length)

function hasNoRemoteError(value: Record<string, unknown>): boolean {
  if (Object.hasOwn(value, 'errcode') && value.errcode !== 0) return false
  if (value.error === undefined || value.error === null) return true
  return z.object({ code: z.literal(0) }).safeParse(value.error).success
}

function confirmedPayload<T>(result: ConnectorCommandResult, schema: z.ZodType<T>): T | undefined {
  if (result.isError || result.executionUncertain || result.notExecuted) return
  try {
    const value: unknown = JSON.parse(result.text)
    if (!value || typeof value !== 'object' || Array.isArray(value)) return
    const envelope = value as Record<string, unknown>
    if (!hasNoRemoteError(envelope)) return
    const body = Object.hasOwn(envelope, 'data') ? envelope.data : envelope
    if (!body || typeof body !== 'object' || Array.isArray(body) || !hasNoRemoteError(body as Record<string, unknown>)) return
    const parsed = schema.safeParse(body)
    return parsed.success ? parsed.data : undefined
  } catch { return undefined }
}
const sendConfirmation = z.object({ success: z.literal(true) })

export class WecomWorkspaceRuntime implements ConnectorRuntimePort {
  private readonly attempts = new Map<string, Attempt>()
  private readonly leases = new Map<string, AbortController>()
  private readonly versions = new Map<string, string>()
  private readonly expired = new Set<string>()
  private readonly channelChanges = new Map<string, AbortController>()
  constructor(private readonly options: {
    store: WecomWorkspaceStore; binary: string
    currentScope(): TaskOwnerScope | null
    open(url: string): Promise<void>
    runner?: WecomRunner
    channel?: WecomChannelPort
  }) {}
  private current(scope: TaskOwnerScope): boolean {
    const current = this.options.currentScope()
    return !!current && key(current) === key(scope)
  }
  private runner: WecomRunner = options => (this.options.runner ?? runWecom)(options)
  private invalidate(scope: TaskOwnerScope): void {
    this.leases.get(key(scope))?.abort()
    this.leases.delete(key(scope))
    this.versions.set(key(scope), randomUUID())
  }
  private cancelChannelChange(scope: TaskOwnerScope): void {
    const id = key(scope)
    this.channelChanges.get(id)?.abort()
    this.channelChanges.delete(id)
  }
  async state(scope: TaskOwnerScope): Promise<ConnectorState> {
    if (!this.current(scope)) return { id: 'wecom', status: 'disconnected' }
    const attempt = this.attempts.get(key(scope))
    const channel = this.options.channel?.state(scope)
    if (attempt?.state.status === 'authorizing') return { ...attempt.state, wecomChannel: channel }
    if (this.expired.has(key(scope))) return { id: 'wecom', status: 'error', error: '企业微信授权已失效，请重新扫码连接。', wecomChannel: channel }
    try {
      const record = await this.options.store.read(scope)
      return record ? { id: 'wecom', status: 'connected', coverage: 'workspace', connectedAt: record.connectedAt, accountLabel: `CLI 绑定：${record.botId}`, notice,
        wecomChannel: channel ?? { status: record.sendFrozen || record.receiveEnabled === false ? 'paused' : record.botSecret ? 'offline' : 'needs-credentials', paired: false, frozen: record.sendFrozen }, error: attempt?.state.error } : attempt?.state ?? { id: 'wecom', status: 'disconnected' }
    } catch (error) { return { id: 'wecom', status: 'error', error: connectorStorageMessage(error, '无法读取本地企业微信授权。') } }
  }
  async connect(scope: TaskOwnerScope): Promise<void> {
    if (!this.current(scope)) throw new Error('WeCom account changed.')
    if (this.attempts.get(key(scope))?.state.status === 'authorizing') return
    this.cancelChannelChange(scope)
    const attempt: Attempt = { controller: new AbortController(), done: Promise.resolve(), state: { id: 'wecom', status: 'authorizing', phase: 'authorization', notice: '请在浏览器中使用企业微信扫码并确认授权。' } }
    this.attempts.set(key(scope), attempt)
    const valid = (): boolean => !attempt.controller.signal.aborted && this.current(scope) && this.attempts.get(key(scope)) === attempt
    let started = false
    let resolveStart!: () => void
    let rejectStart!: (error: Error) => void
    const start = new Promise<void>((resolve, reject) => { resolveStart = resolve; rejectStart = reject })
    attempt.done = this.options.store.authorize(scope, valid, async ({ config, workspace }) => {
      let opening: Promise<void> | undefined
      const result = await this.runner({ binary: this.options.binary, directory: config, cwd: workspace,
        args: ['auth', 'init', '--noninteractive', '--no-browser'], signal: attempt.controller.signal, timeoutMs: 330000,
        onOutput: output => {
          if (opening || !valid()) return
          const url = wecomAuthorizationUrl(output)
          if (!url) return
          opening = this.options.open(url).then(() => {
            if (!valid()) throw new Error('WeCom authorization cancelled.')
            started = true; resolveStart()
          })
          void opening.catch(() => attempt.controller.abort())
        },
      })
      await opening
      if (!opening || result.isError || !valid()) throw new Error('WeCom authorization incomplete.')
      const status = await this.runner({ binary: this.options.binary, directory: config, cwd: workspace, args: ['auth', 'show', '--status'], signal: attempt.controller.signal })
      if (status.isError || status.text.trim() !== 'authorized') throw new Error('WeCom authorization incomplete.')
    }).then(async record => {
      if (!valid()) return
      this.invalidate(scope)
      this.expired.delete(key(scope))
      this.versions.set(key(scope), record.revision)
      this.attempts.delete(key(scope))
      this.startChannel(scope, record)
      const connected = (): boolean => !attempt.controller.signal.aborted && this.current(scope) && this.versions.get(key(scope)) === record.revision
      let page: WecomSuccessPage | undefined
      try {
        page = await WecomSuccessPage.start(connected)
        if (!connected()) { page.close(); return }
        await this.options.open(page.url)
      } catch { page?.close() /* Browser display failure does not undo a completed connection. */ }
    }).catch(() => {
      if (!started) rejectStart(new Error('无法启动企业微信扫码授权，请检查网络或连接器运行组件。'))
      if (this.current(scope) && this.attempts.get(key(scope)) === attempt) attempt.state = { id: 'wecom', status: 'error', error: '企业微信扫码授权未完成或已超时，请重新连接。' }
    })
    return start
  }
  async disconnect(scope: TaskOwnerScope): Promise<void> {
    this.cancelChannelChange(scope)
    const attempt = this.attempts.get(key(scope))
    if (attempt?.state.status === 'authorizing') {
      attempt.controller.abort()
      this.attempts.delete(key(scope))
      await attempt.done
      return
    }
    attempt?.controller.abort()
    this.attempts.delete(key(scope))
    this.invalidate(scope)
    this.options.channel?.stop(scope)
    this.expired.delete(key(scope))
    await attempt?.done
    await this.options.store.clear(scope)
  }
  cancel(): void {
    this.options.channel?.stop()
    for (const attempt of this.attempts.values()) attempt.controller.abort()
    for (const lease of this.leases.values()) lease.abort()
    for (const change of this.channelChanges.values()) change.abort()
    this.channelChanges.clear()
    this.attempts.clear(); this.leases.clear(); this.versions.clear()
  }
  async resume(scope: TaskOwnerScope): Promise<void> {
    const id = key(scope)
    const revision = this.versions.get(id)
    if (!this.current(scope) || this.channelChanges.has(id)) return
    const record = await this.options.store.read(scope)
    if (record && this.current(scope) && !this.channelChanges.has(id) && this.versions.get(id) === revision) this.startChannel(scope, record)
  }
  private startChannel(scope: TaskOwnerScope, record: WecomRecord): void {
    this.options.channel?.start(scope, record)
  }
  async configureWecomChannel(scope: TaskOwnerScope, input: import('../../src/shared/wecom-channel').WecomChannelAction): Promise<void> {
    if (!this.current(scope)) throw new Error('WeCom account changed.')
    const id = key(scope)
    if (this.channelChanges.has(id) || this.attempts.get(id)?.state.status === 'authorizing') throw new Error('企业微信连接设置正在更新。')
    const change = new AbortController()
    this.channelChanges.set(id, change)
    const valid = () => this.current(scope) && !change.signal.aborted && this.channelChanges.get(id) === change
    try {
      const record = await this.options.store.read(scope)
      if (!record || !valid()) throw new Error('WeCom binding missing.')
      if (input.action !== 'credentials' && input.action !== 'receive' && input.action !== 'freeze') {
        await this.options.channel?.configure(scope, record, input)
        return
      }
      const changes = input.action === 'credentials' ? { botSecret: input.secret, receiveEnabled: true } :
        input.action === 'freeze' ? { sendFrozen: input.enabled } : { receiveEnabled: input.enabled }
      try {
        if (input.action === 'credentials' && this.options.channel && (record.botSecret !== input.secret || !record.receiveEnabled)) {
          this.options.channel.stop(scope)
          await this.options.channel.verify({ ...record, ...changes }, change.signal)
        }
        const updated = await this.options.store.updateChannel(scope, record.revision, changes, valid)
        if (valid()) this.startChannel(scope, updated)
      } catch (error) {
        if (valid()) this.startChannel(scope, record)
        throw error
      }
    } finally { if (this.channelChanges.get(id) === change) this.channelChanges.delete(id) }
  }
  async localAuthorization(scope: TaskOwnerScope): Promise<import('../domain/connectors').LocalConnectorAuthorization | undefined> {
    if (!this.current(scope)) return undefined
    const record = await this.options.store.read(scope)
    return record && this.current(scope) ? { revision: record.revision, account: record.botId, command: commandDefinition, } : undefined
  }
  authorizationInvalid(scope: TaskOwnerScope): boolean { return this.expired.has(key(scope)) }
  async binding(scope: TaskOwnerScope): Promise<ConnectorBinding | undefined> {
    if (!this.current(scope) || this.expired.has(key(scope))) return undefined
    const record = await this.options.store.read(scope)
    if (!record) return undefined
    if (!this.versions.has(key(scope))) this.versions.set(key(scope), record.revision)
    if (this.versions.get(key(scope)) !== record.revision) return undefined
    let lease = this.leases.get(key(scope))
    if (!lease) { lease = new AbortController(); this.leases.set(key(scope), lease) }
    const signal = lease.signal
    const valid = (): boolean => !signal.aborted && this.current(scope) && this.versions.get(key(scope)) === record.revision
    const invoke = async (args: string[], source?: AbortSignal, execution?: { output?: ConnectorWorkspaceOutput; files?: ConnectorFileReader }): Promise<ConnectorCommandResult> => {
      const combined = source ? AbortSignal.any([source, signal]) : signal
      try {
        if (!valid() || combined.aborted) throw new Error('WeCom account changed.')
        const fresh = await this.options.store.read(scope)
        if (!fresh || fresh.revision !== record.revision || !valid()) throw new Error('WeCom account changed.')
        const methodName = wecomExecutionMethod(args)
        const sending = frozenMethods.has(methodName)
        const frozen = (): ConnectorCommandResult => ({ text: '企业微信已停止收发，未执行发送。', isError: true, notExecuted: true })
        if (sending && fresh.sendFrozen) return frozen()
        const result = await this.options.store.run<ConnectorCommandResult>(scope, async ({ config, workspace }) => {
          if (!valid() || combined.aborted) throw new Error('WeCom account changed.')
          let command = args
          let method: string | undefined
          if (execution) {
            method = methodName
            const index = args.indexOf('--json')
            if (index !== -1) {
              command = [...args]
              try { command[index + 1] = JSON.stringify(await prepareWecomFiles(method, JSON.parse(args[index + 1]), workspace, execution.files, combined)) }
              catch (error) {
                return { text: error instanceof ConnectorInputError ? error.message : '无法准备本轮授权文件，企业微信调用未执行。', isError: true, notExecuted: true }
              }
            }
            command = [...command, '--output-dir', workspace]
          }
          if (sending) {
            const latest = await this.options.store.read(scope)
            if (!valid() || combined.aborted || latest?.revision !== fresh.revision) throw new Error('WeCom account changed.')
            if (latest.sendFrozen) return frozen()
          }
          const response = await this.runner({ binary: this.options.binary, directory: config, cwd: workspace, token: fresh.token, args: command, signal: combined })
          return method ? publishWecomFiles(method, response, workspace, execution?.output, combined) : response
        })
        if (!valid() || combined.aborted) throw new Error('WeCom account changed.')
        if (result.isError && !result.executionUncertain) {
          try {
            const value = JSON.parse(result.text) as { errcode?: number; error?: { code?: number } }
            if (value.errcode === 853004 || value.error?.code === 853004) { this.expired.add(key(scope)); this.invalidate(scope) }
          } catch { /* Preserve non-JSON errors; never infer expiry from error prose. */ }
        }
        return result
      } catch { return { text: '企业微信调用未完成；若已提交发送，请先核实结果，勿自动重发。', isError: true, executionUncertain: true } }
    }
    const execute = async (input: string[], source?: AbortSignal, execution?: { output?: ConnectorWorkspaceOutput; files?: ConnectorFileReader }): Promise<ConnectorCommandResult> => {
      const args = validateWecomArgs(input)
      if (wecomExecutionMethod(args) !== WECOM_GROUP_SEND) return invoke(args, source, execution)
      const { group_name, content } = wecomGroupSendInput(args)
      const rejected = (text: string): ConnectorCommandResult => ({ text, isError: true, notExecuted: true })
      const directory = await invoke(['message', 'aibot', 'sessions', 'list'], source, {})
      if (directory.isError) return rejected(`未执行群消息发送：无法获取机器人会话列表。\n${directory.text}`)
      const list = confirmedPayload(directory, sessionList)
      if (!list) return rejected('未执行群消息发送：机器人会话列表格式异常，无法确认目标。')
      const matches = list.sessions.filter(item => item.chat_type === 'group' && item.chat_name === group_name)
      if (matches.length === 0) return rejected(`未执行群消息发送：机器人最近会话中未找到群「${group_name}」。请确认机器人已加入该群并有近期会话，或核对准确群名。`)
      if (matches.length !== 1) return rejected(`未执行群消息发送：存在多个同名群「${group_name}」，无法唯一确认目标。`)
      if (source?.aborted || !valid()) return rejected('企微授权已变化或本轮已取消，未执行群消息发送。')
      const sendArgs = validateWecomArgs(['message.aibot.send', '--json', JSON.stringify({
        chat_id: matches[0].chat_id, msg_type: 'markdown', markdown: { content },
      })])
      const result = await invoke(sendArgs, source, {})
      if (result.isError || result.executionUncertain || result.notExecuted) return result
      if (!confirmedPayload(result, sendConfirmation)) return { text: '企业微信未明确确认发送结果，请在目标群核对，不要直接重发。', isError: true, executionUncertain: true }
      return { text: `企业微信已确认机器人向群「${group_name}」提交消息。`, isError: false }
    }
    return { revision: record.revision, servers: [], fetch, commands: [{ ...commandDefinition, optionalWorkspaceOutput: true, reference: async path => {
      if (!valid() || path !== 'SKILL.md') throw new Error('WeCom reference unavailable.')
      return guide
    }, schema: async (path, source) => {
      if (path === WECOM_GROUP_SEND || path === WECOM_GROUP_SEND.replaceAll('.', ' ')) {
        if (!valid() || source?.aborted) return { text: '企业微信授权已变化。', isError: true, notExecuted: true }
        return { text: JSON.stringify(wecomGroupSendSchema), isError: false }
      }
      return invoke(wecomSchemaArgs(path), source)
    },
    scheduledOperation: input => {
      try { return { identity: ['command', 'wecom', validateWecomArgs(input)] } }
      catch { return undefined }
    },
    execute: (args, _workspace, source, _scheduled, output, files) => execute(args, source, { output, files }),
    }] }
  }
}
