import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import type { WecomChannelAction, WecomChannelState } from '../../src/shared/wecom-channel'
import type { TaskOwnerScope } from '../data/scope-path'
import type { WecomChannelSettings, WecomChannelStore } from '../data/wecom-channel-store'
import type { OpenWecomTransport, WecomChannelBinding, WecomChannelPort, WecomIncoming, WecomTransport } from '../domain/wecom-channel'
import { ConnectorInputError } from '../domain/connectors'
import { WriteChain } from '../data/write-chain'

const sameOwner = (first: TaskOwnerScope | null, second: TaskOwnerScope) => first?.memberId === second.memberId && first.enterpriseId === second.enterpriseId
const shortCode = () => randomBytes(9).toString('base64url')
const expiry = 5 * 60_000
const hash = (...input: string[]) => createHash('sha256').update(JSON.stringify(input)).digest('hex')
type RunResult = { state: 'pending' | 'failed' | 'cancelled' } | { state: 'completed'; text: string }
type RunInput = { owner: TaskOwnerScope; revision: string; modelId: string; taskId: string; runId: string; message: WecomIncoming;
  transport: WecomTransport; signal: AbortSignal }
interface Session {
  owner: TaskOwnerScope
  binding: WecomChannelBinding
  controller: AbortController
  status: WecomChannelState['status']
  settings?: WecomChannelSettings
  transport?: WecomTransport
  challenge?: NonNullable<WecomChannelState['challenge']> & { modelId: string }
  autoPairAttempted?: boolean
  test?: NonNullable<WecomChannelState['test']>
  received?: number
  replied?: number
  pending: number
  taskCreated?: boolean
}

export class WecomChannelService implements WecomChannelPort {
  private session?: Session
  private readonly turns = new WriteChain()

  constructor(private readonly options: {
    scope(): TaskOwnerScope | null
    settings: WecomChannelStore
    open: OpenWecomTransport
    authorizeModel(modelId: string): Promise<boolean>
    resolveDefaultModel(): Promise<string | undefined>
    run(input: RunInput): Promise<RunResult>
    taskExists?(owner: TaskOwnerScope, taskId: string): Promise<boolean>
    deliverFiles?(input: RunInput): Promise<string | undefined>
  }) {}

  state(scope: TaskOwnerScope): WecomChannelState | undefined {
    const session = this.session
    if (!session || !sameOwner(session.owner, scope)) return undefined
    const challenge = session.challenge
    return { status: session.status, paired: Boolean(session.settings?.sender), taskId: session.taskCreated ? session.settings?.taskId : undefined,
      frozen: session.binding.sendFrozen,
      personalChatId: session.settings?.sender,
      lastReceivedAt: session.received, lastRepliedAt: session.replied,
      groups: session.settings?.groups.map(({ id, enabled }) => ({ id, enabled })),
      challenge: challenge && challenge.expiresAt > Date.now()
        ? { ...challenge, awaitingConfirmation: Boolean(challenge.sender) } : undefined,
      test: session.test && session.test.expiresAt > Date.now() ? session.test : undefined }
  }

  start(owner: TaskOwnerScope, binding: WecomChannelBinding, force = false): void {
    if (!sameOwner(this.options.scope(), owner)) return
    const current = this.session
    if (!force && current && sameOwner(current.owner, owner) && current.binding.revision === binding.revision &&
        current.binding.botId === binding.botId && current.binding.botSecret === binding.botSecret &&
        current.binding.receiveEnabled === binding.receiveEnabled && current.binding.sendFrozen === binding.sendFrozen &&
        current.status !== 'error' && current.status !== 'conflict') return
    this.stop()
    const status = binding.sendFrozen || binding.receiveEnabled === false ? 'paused' : binding.botSecret ? 'connecting' : 'needs-credentials'
    const session: Session = { owner, binding, status, controller: new AbortController(), pending: 0 }
    this.session = session
    void this.initialize(session).catch(() => {
      if (this.session === session) session.status = 'error'
    })
  }

  stop(scope?: TaskOwnerScope): void {
    const session = this.session
    if (!session || (scope && !sameOwner(session.owner, scope))) return
    this.session = undefined
    session.controller.abort()
    session.transport?.stop()
  }

  async verify(binding: WecomChannelBinding, signal: AbortSignal): Promise<void> {
    const secret = binding.botSecret
    if (!secret) throw new ConnectorInputError('请填写同一机器人的 Secret。')
    const timeout = AbortSignal.any([signal, AbortSignal.timeout(12000)])
    let transport: WecomTransport | undefined
    let abort = () => undefined as void
    try {
      timeout.throwIfAborted()
      await new Promise<void>((resolve, reject) => {
        abort = () => reject(new ConnectorInputError(signal.aborted ? '企微长连接验证已取消。' : '企微长连接验证超时。'))
        timeout.addEventListener('abort', abort, { once: true })
        transport = this.options.open({ botId: binding.botId, secret }, {
          status: status => {
            if (status === 'online') resolve()
            else if (status === 'error' || status === 'conflict') reject(new ConnectorInputError('无法订阅企微机器人，请检查长连接设置和 Secret。'))
          },
          message: () => undefined,
        })
      })
    } finally { timeout.removeEventListener('abort', abort); transport?.stop() }
  }

  private async initialize(session: Session): Promise<void> {
    session.settings = await this.options.settings.read(session.owner, session.binding.revision)
    this.assert(session)
    if (session.settings.taskId && this.options.taskExists) {
      session.taskCreated = await this.options.taskExists(session.owner, session.settings.taskId)
      this.assert(session)
    }
    if (!session.binding.botSecret || session.status === 'paused') return
    session.transport = this.options.open({ botId: session.binding.botId, secret: session.binding.botSecret }, {
      status: next => {
        if (this.session !== session) return
        session.status = next
        if (next === 'online') void this.prepareDefaultPairing(session)
      },
      message: message => {
        if (this.session !== session || session.status !== 'online' || session.pending >= 32) return
        session.pending++
        const destination = message.chatId ?? message.sender
        void this.turns.run(hash(session.binding.revision, message.chatId ? 'group' : 'single', destination),
          () => this.receive(session, message)).catch(() => undefined).finally(() => { session.pending-- })
      },
    })
  }

  private createChallenge(modelId: string): NonNullable<Session['challenge']> {
    return { id: randomUUID(), text: '元机配对 ' + shortCode(), modelId, awaitingConfirmation: false, expiresAt: Date.now() + expiry }
  }

  private async prepareDefaultPairing(session: Session): Promise<void> {
    if (session.autoPairAttempted || session.settings?.sender || session.settings?.autoPairSuppressed || session.challenge) return
    session.autoPairAttempted = true
    try {
      const modelId = await this.options.resolveDefaultModel()
      this.assert(session)
      if (!modelId || session.settings?.sender || session.settings?.autoPairSuppressed || session.challenge) return
      if (session.status !== 'online') {
        // The current lookup finished while the socket was reconnecting.
        session.autoPairAttempted = false
        return
      }
      session.challenge = this.createChallenge(modelId)
    } catch { /* Manual pairing remains available if the model catalog is unavailable. */ }
  }

  private assert(session: Session): void {
    if (this.session !== session || session.controller.signal.aborted || !sameOwner(this.options.scope(), session.owner)) {
      throw new ConnectorInputError('企业微信会话授权已变化。')
    }
  }

  assertTurn(scope: TaskOwnerScope, revision: string, taskId: string): AbortSignal {
    const session = this.session
    if (!session?.settings || !sameOwner(session.owner, scope) || session.binding.revision !== revision ||
        !(session.settings.taskId === taskId || session.settings.groups.some(group => group.enabled && group.taskId === taskId))) {
      throw new ConnectorInputError('企业微信任务授权已撤销。')
    }
    this.assert(session)
    return session.controller.signal
  }

  private async update(session: Session, apply: (value: WecomChannelSettings) => boolean): Promise<boolean> {
    const value = await this.options.settings.update(session.owner, session.binding.revision, () => this.assert(session), apply)
    if (value) session.settings = value
    return !!value
  }

  async configure(scope: TaskOwnerScope, binding: WecomChannelBinding, input: WecomChannelAction): Promise<void> {
    const session = this.session
    if (!session || session.binding.revision !== binding.revision || !sameOwner(session.owner, scope)) throw new ConnectorInputError('企业微信会话尚未就绪。')
    this.assert(session)
    if (input.action === 'unpair') {
      await this.update(session, value => {
        delete value.sender; delete value.modelId; delete value.taskId
        value.autoPairSuppressed = true
        value.groups = []
        return true
      })
      this.start(scope, binding, true)
      return
    }
    if (session.status !== 'online' || !session.transport) throw new ConnectorInputError('请先上线企微机器人。')
    switch (input.action) {
      case 'pair': {
        if (!await this.options.authorizeModel(input.modelId)) throw new ConnectorInputError('所选模型当前不可用。')
        this.assert(session)
        if (session.status !== 'online') throw new ConnectorInputError('请先上线企微机器人。')
        session.challenge = this.createChallenge(input.modelId)
        break
      }
      case 'confirm': {
        const pending = session.challenge
        if (!pending?.sender || pending.id !== input.challenge || pending.expiresAt <= Date.now()) throw new ConnectorInputError('配对请求已失效。')
        session.challenge = undefined
        const sender = pending.sender
        const replacesPairing = session.settings?.sender !== undefined &&
          (session.settings.sender !== sender || session.settings.modelId !== pending.modelId)
        await this.update(session, value => {
          if (value.sender !== sender || value.modelId !== pending.modelId) {
            value.taskId = randomUUID()
            value.groups = []
            session.taskCreated = false
          }
          value.sender = sender; value.modelId = pending.modelId
          return true
        })
        if (replacesPairing) this.start(scope, binding, true)
        break
      }
      case 'test': session.test = { text: '元机测试 ' + shortCode(), state: 'waiting', expiresAt: Date.now() + expiry }; break
      case 'group': {
        const changed = await this.update(session, value => {
          const group = value.groups.find(item => item.id === input.chatId)
          if (!group || !value.sender) return false
          if (input.enabled && !group.enabled) group.taskId = randomUUID()
          group.enabled = input.enabled
          return true
        })
        if (!changed) throw new ConnectorInputError('企微群会话尚未登记。')
        if (!input.enabled) this.start(scope, binding, true)
        break
      }
      case 'send': {
        const target = session.settings?.sender === input.chatId || session.settings?.groups.some(group => group.id === input.chatId && group.enabled)
        if (!target) throw new ConnectorInputError('当前企微会话没有主动发送授权。')
        try { await session.transport.send(input.chatId, input.content) }
        catch { throw new ConnectorInputError('企业微信未确认提交，请先在目标会话核对，不要直接重发。') }
        this.assert(session)
        session.replied = Date.now()
        break
      }
    }
  }

  private async receive(session: Session, message: WecomIncoming): Promise<void> {
    this.assert(session)
    if (!session.transport || session.status !== 'online') return
    const test = session.test
    const challenge = session.challenge
    if (!message.chatId && test?.state === 'waiting' && test.expiresAt > Date.now() && message.text === test.text) {
      test.state = 'received'
      await message.reply(randomUUID(), '元机已收到这条测试消息。', true).then(() => { test.state = 'replied' }, () => { test.state = 'failed' })
      return
    }
    if (!message.chatId && challenge && !challenge.sender && challenge.expiresAt > Date.now() && message.text === challenge.text) {
      challenge.sender = message.sender
      await message.reply(randomUUID(), '请在元机确认配对。', true)
      return
    }
    const settings = session.settings
    if (!settings?.sender || settings.sender !== message.sender || !settings.modelId) return
    const chatId = message.chatId
    const group = chatId ? settings.groups.find(item => item.id === chatId) : undefined
    if (chatId && !group) {
      await this.update(session, value => {
        if (value.groups.length >= 50 || value.groups.some(item => item.id === chatId)) return false
        value.groups.push({ id: chatId, enabled: false })
        return true
      })
      return
    }
    const taskId = chatId ? group?.enabled ? group.taskId : undefined : settings.taskId
    if (!taskId || (!message.text && !message.media.length)) return
    const runId = hash(session.binding.revision, message.sender, chatId ?? '', message.id)
    if (settings.seen.includes(runId)) return
    const signal = session.controller.signal
    const streamId = randomUUID()
    session.received = Date.now()
    const assert = () => { this.assert(session); this.assertTurn(session.owner, session.binding.revision, taskId) }
    assert()
    let final = '元机处理未完成，请在桌面查看。'
    let recorded = false
    try {
      const input = { owner: session.owner, revision: session.binding.revision, modelId: settings.modelId,
        taskId, runId, message, transport: session.transport, signal }
      let result = await this.options.run(input)
      // The run ID is stable across retries. Record the receipt only after the durable queue accepts it.
      if (!await this.update(session, value => {
        if (value.seen.includes(runId)) return false
        value.seen.push(runId)
        if (value.seen.length > 2048) value.seen.shift()
        return true
      })) return
      recorded = true
      if (!chatId && (result.state === 'pending' || result.state === 'completed')) session.taskCreated = true
      if (result.state === 'pending') {
        assert()
        try { await message.reply(streamId, '元机正在处理…', false) } catch { /* no automatic resend */ }
      }
      for (let tick = 0; result.state === 'pending' && tick < 240; tick++) {
        await delay(1000, undefined, { signal })
        assert()
        result = await this.options.run(input)
      }
      if (result.state === 'cancelled') return
      if (result.state === 'completed') {
        final = result.text || '元机已完成处理，请在桌面查看结果。'
        assert()
        const delivery = await this.options.deliverFiles?.(input)
        if (delivery) final = `${final.slice(0, 3600)}\n\n${delivery}`
      }
    } catch {
      if (!recorded) return
      // No raw platform errors or credentials in replies.
    }
    assert()
    await message.reply(streamId, final, true)
    session.replied = Date.now()
  }
}
