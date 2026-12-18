import { createHash, randomUUID } from 'node:crypto'
import { DEFAULT_WECHAT_PERMISSION, type WechatConnectorState, type WechatMediaInfo, type WechatMediaKind,
  type WechatPermissionPreset, type WechatScanDisplay, type WechatScanProgress } from '../../src/shared/wechat-connector'
import type { TaskOwnerScope } from '../data/scope-path'
import type { WechatBindingStore } from '../data/wechat-binding-store'
import type { WechatInboxStore } from '../data/wechat-inbox-store'
import { WriteChain } from '../data/write-chain'
import type { ActiveWechatWorkspace, WechatBinding, WechatConversationInput, WechatConversationTurn, WechatWorkspaceLocation } from '../domain/wechat-inbox'
import { assertWechatWorkspace } from '../data/wechat-workspace'
import { AppError } from '../errors/app-error'
import type { WechatIlinkScan } from '../runtime/wechat-ilink'
import type { WechatMediaFile } from '../runtime/wechat-ilink-media'
import { WechatOutboundUnavailableError } from '../errors/wechat-outbound-error'
import { requireScope, type ScopeSource } from './scope-guard'
import type { WechatChannel, WechatChannelStatus } from './wechat-channel'

type ScannedAccount = Extract<Awaited<ReturnType<WechatIlinkScan['poll']>>, { state: 'confirmed' }>
const scanTtlMs = 5 * 60_000
interface WechatMediaPort {
  list(): Promise<WechatMediaInfo[]>
  save(id: string, destination: string): Promise<void>
  send(kind: WechatMediaKind, path: string): Promise<boolean>
}
type ChannelHandle = { channel: Pick<WechatChannel, 'start' | 'stop'>; settled(runId: string): Promise<void>; media?: WechatMediaPort;
  whenIdle?(operation: () => Promise<void>): Promise<void>
  sendConversationMedia?(load: (signal: AbortSignal) => Promise<WechatMediaFile>, signal: AbortSignal, runId?: string): Promise<boolean>
  sendText?(body: string, signal: AbortSignal): Promise<boolean>
  approve?(runId: string, summary: string, signal: AbortSignal): Promise<boolean>
  image?(runId: string, signal: AbortSignal): Promise<WechatConversationTurn['image']> }
interface Session {
  owner: TaskOwnerScope
  state: WechatConnectorState
  scan?: Scan
  live?: { taskId: string; handle?: ChannelHandle; binding: WechatBinding; workspace: AbortController }
}
interface Scan {
  id: string
  controller: AbortController
  expiry: AbortSignal
  remote?: Pick<WechatIlinkScan, 'display' | 'poll' | 'close'>
  candidate?: ScannedAccount
}
interface Options {
  scope: ScopeSource
  storageAvailable(): boolean
  bindings: Pick<WechatBindingStore, 'read' | 'write'>
  inbox: Pick<WechatInboxStore, 'clear' | 'read'>
  createConversation(owner: TaskOwnerScope, taskId: string, model: { modelId: string; subscriptionId: string }, assertCurrent: () => void,
    permissionPreset: WechatPermissionPreset): Promise<WechatWorkspaceLocation>
  scan(signal: AbortSignal): Promise<NonNullable<Scan['remote']>>
  openBackup(url: string): Promise<void>
  authorizeModel(modelId: string): Promise<{ subscriptionId: string; modelId: string } | null>
  open(owner: TaskOwnerScope, binding: WechatBinding, isCurrent: () => boolean, onStatus: (state: WechatChannelStatus) => void,
    workspace: () => ActiveWechatWorkspace | undefined): Promise<ChannelHandle>
  scanExpiry?: () => AbortSignal
}

function sameOwner(a: TaskOwnerScope | null, b: TaskOwnerScope): boolean {
  return a?.memberId === b.memberId && a.enterpriseId === b.enterpriseId
}

export class WechatBindingService {
  private readonly writes = new WriteChain()
  private session?: Session

  constructor(private readonly options: Options) {}

  resume(): Promise<void> {
    const owner = this.options.scope.currentScope()
    if (!owner || this.session) return Promise.resolve()
    const session: Session = { owner: { ...owner }, state: { status: 'loading' } }
    this.session = session
    return this.writes.run('lifecycle', async () => {
      if (!this.isCurrent(session)) return
      if (!this.options.storageAvailable()) { session.state = { status: 'unavailable' }; return }
      try {
        const binding = await this.options.bindings.read(session.owner)
        if (!this.isCurrent(session)) return
        if (binding === null) await this.options.inbox.clear(session.owner)
        if (!binding) { session.state = { status: 'unbound' }; return }
        await this.activate(session, binding)
      } catch {
        if (this.isCurrent(session)) session.state = { status: 'error' }
      }
    })
  }

  stop(): Promise<void> {
    const session = this.session
    this.session = undefined
    if (session) this.closeScan(session)
    const stopped = session ? this.stopChannel(session) : Promise.resolve()
    void stopped.catch(() => undefined)
    return this.writes.run('lifecycle', () => stopped)
  }

  state(): WechatConnectorState {
    const owner = requireScope(this.options.scope)
    const session = this.session
    if (!session || !sameOwner(owner, session.owner)) return { status: 'loading' }
    const live = session.live
    const target = live?.binding.conversation
    const workspacePath = live && !live.workspace.signal.aborted ? (target?.workspace ?? live.binding.workspace)?.path : undefined
    return { ...session.state, ...(target ? { taskId: target.taskId, sharedConversation: true } : {}), ...(workspacePath ? { workspacePath } : {}) }
  }

  hasConversationFullFileAccess(owner: TaskOwnerScope, taskId: string, workspacePath: string): boolean {
    const session = this.session, live = session?.live, target = live?.binding.conversation
    if (!session || !this.isCurrent(session) || !sameOwner(owner, session.owner) || !live || live.workspace.signal.aborted ||
        !['starting', 'online', 'retrying'].includes(session.state.status) || target?.fullFileAccess !== true ||
        target.taskId !== taskId || target.workspace.path !== workspacePath) return false
    try { assertWechatWorkspace(target.workspace); return true }
    catch { return false }
  }

  whenLegacyConversationIdle(taskId: string, bindingId: string, operation: (assertCurrent: () => void) => Promise<void>): Promise<void> {
    const session = this.requireSession(), live = session.live
    const assertCurrent = () => {
      if (!this.isCurrent(session) || !live || session.live !== live || live.taskId !== taskId || live.binding.bindingId !== bindingId ||
          live.binding.conversation || !['online', 'retrying'].includes(session.state.status)) {
        throw new AppError('INVALID_STATE', { message: '微信会话未连接，无法切换回复模型。' })
      }
    }
    assertCurrent()
    if (!live?.handle?.whenIdle) throw new AppError('INVALID_STATE')
    return live.handle.whenIdle(async () => {
      assertCurrent()
      await operation(assertCurrent)
    })
  }

  async conversationTurn(taskId: string, runId: string, inputId: string, source: WechatConversationInput, signal: AbortSignal): Promise<WechatConversationTurn> {
    const session = this.requireSession(), live = session.live, target = live?.binding.conversation
    if (!live?.handle?.approve || !target || runId !== inputId || live.binding.bindingId !== source.bindingId ||
        target.taskId !== taskId || target.workspace.revision !== source.revision) throw new AppError('INVALID_STATE')
    const binding = live.binding, handle = live.handle, workspace = { ...target.workspace, signal: live.workspace.signal }
    const assertCurrent = () => {
      signal.throwIfAborted(); workspace.signal.throwIfAborted()
      if (!this.isCurrent(session) || session.live !== live || live.binding !== binding || !['online', 'retrying'].includes(session.state.status)) throw new AppError('INVALID_STATE')
      assertWechatWorkspace(workspace)
    }
    assertCurrent()
    const image = source.image ? await handle.image?.(runId, AbortSignal.any([signal, workspace.signal])) : undefined
    assertCurrent()
    if (source.image && !image) throw new AppError('NOT_FOUND')
    return { workspace, image, fullFileAccess: target.fullFileAccess, assertCurrent, approve: async (summary, approvalSignal) => {
      assertCurrent()
      const approved = await handle.approve!(runId, summary, AbortSignal.any([approvalSignal, workspace.signal]))
      assertCurrent()
      return approved
    } }
  }

  conversationFiles(taskId: string, workspacePath: string, signal: AbortSignal, wechatRunId?: string) {
    const session = this.session, live = session?.live, binding = live?.binding, target = binding?.conversation
    const handle = live?.handle
    if (!session || !live || !target || !handle?.sendConversationMedia || target.taskId !== taskId || target.workspace.path !== workspacePath ||
        !this.isCurrent(session)) return undefined
    const combined = AbortSignal.any([signal, live.workspace.signal])
    const assertCurrent = () => {
      combined.throwIfAborted()
      if (!this.isCurrent(session) || session.live !== live || live.binding !== binding || !['online', 'retrying'].includes(session.state.status)) {
        throw new AppError('INVALID_STATE', { message: '微信连接器当前不可用；若授权失效，请重新扫码。' })
      }
      assertWechatWorkspace(target.workspace)
    }
    return { fullFileAccess: target.fullFileAccess, send: async (load: (signal: AbortSignal) => Promise<WechatMediaFile>, toolSignal?: AbortSignal) => {
      assertCurrent()
      return handle.sendConversationMedia!(async transferSignal => {
        assertCurrent()
        const file = await load(transferSignal)
        transferSignal.throwIfAborted()
        assertCurrent()
        return file
      }, toolSignal ? AbortSignal.any([combined, toolSignal]) : combined, wechatRunId)
    } }
  }

  outbound(owner: TaskOwnerScope, signal?: AbortSignal) {
    const session = this.session, live = session?.live, handle = live?.handle
    const ready = () => {
      signal?.throwIfAborted()
      if (!session || !this.isCurrent(session) || !sameOwner(owner, session.owner)) throw new AppError('AUTH_REQUIRED')
      if (session.state.status === 'rebind') throw new WechatOutboundUnavailableError('wechat-rebind')
      if (session.state.status === 'unbound') throw new WechatOutboundUnavailableError('wechat-unbound')
      if (!live || session.live !== live || !handle?.sendText || !handle.sendConversationMedia || !['online', 'retrying'].includes(session.state.status)) {
        throw new AppError('INVALID_STATE', { message: '微信连接器当前不可用，请在连接器中检查绑定。' })
      }
      return { sendText: handle.sendText, sendMedia: handle.sendConversationMedia }
    }
    const withSignal = (toolSignal?: AbortSignal) => AbortSignal.any([...(signal ? [signal] : []), ...(toolSignal ? [toolSignal] : [])])
    return {
      recipientKey: live && createHash('sha256').update(live.binding.credentials.senderId).digest('hex'),
      sendText: async (body: string, toolSignal?: AbortSignal) => ready().sendText(body, withSignal(toolSignal)),
      send: async (load: (signal: AbortSignal) => Promise<WechatMediaFile>, toolSignal?: AbortSignal) => ready().sendMedia(async transferSignal => {
        const file = await load(transferSignal)
        ready()
        return file
      }, withSignal(toolSignal)),
    }
  }

  workspaceChange(taskId: string): (selected: WechatWorkspaceLocation | undefined) => Promise<void> {
    const session = this.requireSession()
    const live = session.live
    if (!live || live.binding.conversation || live.taskId !== taskId || !live.handle || !['online', 'retrying'].includes(session.state.status)) throw new AppError('INVALID_STATE')
    const previous = live.binding
    return selected => this.writes.run('lifecycle', async () => {
      const assertLive = () => {
        if (!this.isCurrent(session) || session.live !== live || live.binding !== previous || !['online', 'retrying'].includes(session.state.status)) throw new AppError('INVALID_STATE')
      }
      assertLive()
      if (selected) assertWechatWorkspace(selected)
      const { workspace: _previous, ...binding } = previous
      const next = { ...binding, ...(selected ? { workspace: { ...selected, revision: randomUUID() } } : {}) }
      live.workspace.abort()
      await this.options.bindings.write(session.owner, next)
      assertLive()
      live.binding = next
      live.workspace = new AbortController()
    })
  }

  media(taskId: string): WechatMediaPort {
    const session = this.requireSession()
    const live = session.live
    const media = live && (live.binding.conversation?.taskId ?? live.taskId) === taskId ? live.handle?.media : undefined
    if (session.state.status !== 'online' || !media) throw new AppError('INVALID_STATE', { message: '微信连接器暂不可用。' })
    const assertLive = () => {
      if (!this.isCurrent(session) || session.live !== live || session.state.status !== 'online') throw new AppError('INVALID_STATE')
    }
    return {
      list: async () => { assertLive(); const items = await media.list(); assertLive(); return items },
      save: (id, path) => { assertLive(); return media.save(id, path) },
      send: (kind, path) => { assertLive(); return media.send(kind, path) },
    }
  }

  async begin(scanId: string): Promise<WechatScanDisplay> {
    const session = this.requireSession()
    if (session.state.status !== 'unbound' || session.scan || !this.options.storageAvailable()) throw new AppError('INVALID_STATE')
    const expiresAt = Date.now() + scanTtlMs
    const scan: Scan = { id: scanId, controller: new AbortController(), expiry: this.options.scanExpiry?.() ?? AbortSignal.timeout(scanTtlMs) }
    session.scan = scan
    scan.expiry.addEventListener('abort', () => { if (session.scan === scan) this.closeScan(session) }, { once: true, signal: scan.controller.signal })
    try {
      scan.remote = await this.options.scan(AbortSignal.any([scan.controller.signal, scan.expiry]))
      const display = scan.remote.display()
      if (!this.isCurrent(session) || session.scan !== scan || scan.expiry.aborted || !display) throw new AppError('INVALID_STATE')
      return { scanId, expiresAt, qrPayload: display.qrPayload, hasBackupLink: !!display.backupUrl }
    } catch {
      if (session.scan === scan) this.closeScan(session)
      else scan.remote?.close()
      throw new AppError('INVALID_STATE', { message: '无法生成微信绑定二维码，请重试。' })
    }
  }

  async poll(scanId: string, pin?: string): Promise<WechatScanProgress> {
    const session = this.requireSession()
    const scan = session.scan
    if (!scan || scan.id !== scanId || scan.expiry.aborted) return { state: 'expired' }
    if (!scan.remote || scan.candidate) throw new AppError('INVALID_STATE')
    const result = await scan.remote.poll(scan.controller.signal, pin).catch(error => {
      if (!this.isCurrent(session) || session.scan !== scan) return { state: 'expired' } as const
      throw error
    })
    if (!this.isCurrent(session) || session.scan !== scan || scan.expiry.aborted) return { state: 'expired' }
    if (result.state === 'confirmed') {
      scan.remote.close()
      scan.remote = undefined
      scan.candidate = result
      // iLink supplies an internal peer ID, not the user's public WeChat ID or phone number.
      return { state: 'awaiting_consent' }
    }
    if (result.state === 'expired' || result.state === 'unsupported_region' || result.state === 'already_bound') this.closeScan(session)
    return result
  }

  async openBackup(scanId: string): Promise<void> {
    const session = this.requireSession()
    const scan = session.scan
    const url = scan?.id === scanId && !scan.expiry.aborted ? scan.remote?.display()?.backupUrl : undefined
    if (!url) throw new AppError('INVALID_STATE')
    try { await this.options.openBackup(url) }
    catch { throw new AppError('INVALID_STATE', { message: '无法打开微信备用链接。' }) }
  }

  cancel(scanId: string): void {
    const session = this.requireSession()
    if (session.scan?.id === scanId) this.closeScan(session)
  }

  confirm(scanId: string, modelId: string, permissionPreset = DEFAULT_WECHAT_PERMISSION, allowFullFileAccess?: true): Promise<void> {
    const session = this.requireSession()
    const scan = session.scan
    return this.writes.run('lifecycle', async () => {
      const candidate = scan?.candidate
      const isCurrent = () => this.isCurrent(session) && !!scan && scan.id === scanId && session.scan === scan && !scan.expiry.aborted
      if (!candidate || !isCurrent()) throw new AppError('INVALID_STATE')
      const fullFileAccess = permissionPreset === 'full-local'
      if (fullFileAccess && allowFullFileAccess !== true) throw new AppError('INVALID_STATE', { message: '请确认允许绑定的微信账号完全访问本机文件。' })
      const grant = await this.options.authorizeModel(modelId)
      if (!isCurrent()) throw new AppError('INVALID_STATE')
      if (!grant || grant.modelId !== modelId) throw new AppError('MODEL_NOT_ALLOWED')
      const binding: WechatBinding = { version: 1, bindingId: randomUUID(), taskId: randomUUID(), modelId, subscriptionId: grant.subscriptionId,
        pendingConversationId: randomUUID(), pendingPermissionPreset: permissionPreset,
        ...(fullFileAccess ? { pendingFullFileAccess: true } : {}),
        credentials: { ...candidate.credentials, senderId: candidate.scannedPeer } }
      // Clear any orphaned context before making the new generation durable.
      await this.options.inbox.clear(session.owner)
      if (!isCurrent()) throw new AppError('INVALID_STATE')
      this.closeScan(session)
      session.state = { status: 'starting' }
      try {
        await this.options.bindings.write(session.owner, binding)
        if (this.isCurrent(session) && session.state.status === 'starting') await this.activate(session, binding)
      } catch (error) {
        if (this.isCurrent(session)) session.state = { status: 'error' }
        throw error
      }
    })
  }

  disconnect(): Promise<void> {
    const session = this.requireSession()
    if (['loading', 'unavailable', 'unbound'].includes(session.state.status)) throw new AppError('INVALID_STATE')
    this.closeScan(session)
    session.state = { status: 'loading' }
    const stopped = this.stopChannel(session)
    // A confirm operation may still be ahead of disconnect in the write chain.
    void stopped.catch(() => undefined)
    return this.writes.run('lifecycle', async () => {
      try {
        await stopped
        // Commit revocation before clearing context; restart completes cleanup after an interruption.
        await this.options.bindings.write(session.owner, null)
        await this.options.inbox.clear(session.owner)
        if (this.isCurrent(session)) session.state = { status: 'unbound' }
      } catch (error) {
        if (this.isCurrent(session)) session.state = { status: 'error' }
        throw error
      }
    })
  }

  settled(taskId: string, runId: string, owner: TaskOwnerScope): Promise<void> | undefined {
    const session = this.session
    if (session && this.isCurrent(session) && sameOwner(owner, session.owner) && session.live?.taskId === taskId) {
      return session.live.handle?.settled(runId)
    }
  }

  private async activate(session: Session, binding: WechatBinding): Promise<void> {
    if (binding.pendingConversationId) {
      const { pendingConversationId: taskId, pendingPermissionPreset = DEFAULT_WECHAT_PERMISSION, pendingFullFileAccess, ...saved } = binding
      const fullFileAccess = pendingPermissionPreset === 'full-local' && pendingFullFileAccess === true
      const permissionPreset = pendingPermissionPreset === 'full-local' && !fullFileAccess ? DEFAULT_WECHAT_PERMISSION : pendingPermissionPreset
      const assertCurrent = () => {
        if (!this.isCurrent(session) || session.state.status !== 'starting') throw new AppError('INVALID_STATE')
      }
      session.state = { status: 'starting' }
      // Reserve the task ID durably so restart can finish provisioning the same chat.
      const location = await this.options.createConversation(session.owner, taskId, { modelId: binding.modelId, subscriptionId: binding.subscriptionId }, assertCurrent, permissionPreset)
      assertCurrent()
      binding = { ...saved, conversation: { taskId, workspace: { ...location, revision: randomUUID() }, ...(fullFileAccess ? { fullFileAccess: true } : {}) } }
      await this.options.bindings.write(session.owner, binding)
      assertCurrent()
    }
    const live: NonNullable<Session['live']> = { taskId: binding.taskId, binding, workspace: new AbortController() }
    session.live = live
    const isCurrent = () => this.isCurrent(session) && session.live === live
    const journal = await this.options.inbox.read(session.owner)
    if (!isCurrent()) return
    if (journal && (journal.bindingId !== binding.bindingId || journal.taskId !== binding.taskId || journal.status === 'disconnected')) {
      throw new AppError('INVALID_STATE')
    }
    if (journal?.status === 'rebind') { session.state = { status: 'rebind', taskId: binding.taskId }; return }
    session.state = { status: 'starting', taskId: binding.taskId }
    const handle = await this.options.open(session.owner, binding, isCurrent, status => {
      if (isCurrent()) session.state = { status: status === 'stopped' ? 'error' : status, taskId: binding.taskId }
    }, () => {
      if (!isCurrent() || live.workspace.signal.aborted || !live.binding.workspace) return undefined
      return { ...live.binding.workspace, signal: live.workspace.signal }
    })
    if (!isCurrent()) { await handle.channel.stop(); return }
    live.handle = handle
    handle.channel.start()
  }

  private stopChannel(session: Session): Promise<void> {
    const live = session.live
    session.live = undefined
    live?.workspace.abort()
    return live?.handle?.channel.stop() ?? Promise.resolve()
  }

  private closeScan(session: Session): void {
    const scan = session.scan
    session.scan = undefined
    scan?.controller.abort()
    scan?.remote?.close()
    if (scan) scan.candidate = undefined
  }

  private isCurrent(session: Session): boolean {
    return this.session === session && sameOwner(this.options.scope.currentScope(), session.owner)
  }

  private requireSession(): Session {
    requireScope(this.options.scope)
    if (!this.session || !this.isCurrent(this.session)) throw new AppError('INVALID_STATE')
    return this.session
  }
}
