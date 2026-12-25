import { databaseCredentialsSchema, type DatabaseCredentials, gitHubCredentialsSchema, qqMailCredentialsSchema, WANGDIANTONG_CREDENTIALS_INVALID, wangdiantongCredentialsSchema, type ConnectorId, type ConnectorState, type GitHubCredentials, type QQMailCredentials, type WangdiantongCredentials, type YutongCredentials, yutongCredentialsSchema } from '../../src/shared/connectors'
import { MAIL_ASSISTANT_INVALID, mailAssistantCredentialsSchema, type MailAssistantCredentials } from '../../src/shared/mail-assistant'
import { ConnectorInputError, ScheduledConnectorError } from '../domain/connectors'
import type { ScheduledConnectorCatalog, ScheduledConnectorEntry } from '../../src/shared/scheduled-tasks'
import type { ConnectorBinding, ConnectorRegistryPort } from '../domain/connectors'
import type { TaskOwnerScope } from '../data/scope-path'
import { appError } from '../errors/app-error'
import { resolveDouyinShortLink } from '../runtime/douyin-share-link'
import { requireScope, type ScopeSource } from './scope-guard'

export class ConnectorService {
  constructor(private readonly scope: ScopeSource, private readonly runtime: () => Promise<ConnectorRegistryPort>) {}
  async state(id: ConnectorId): Promise<ConnectorState> {
    const owner = requireScope(this.scope)
    return (await (await this.runtime()).provider(id)).state(owner)
  }
  async connect(id: ConnectorId): Promise<void> {
    const owner = requireScope(this.scope)
    if (id === 'github') throw appError('INVALID_ARGUMENT', { message: '请填写 GitHub 个人访问令牌后连接。' })
    if (id === 'database') throw appError('INVALID_ARGUMENT', { message: '请填写数据库连接信息。' })
    if (id === 'yutong') throw appError('INVALID_ARGUMENT', { message: '请填写宇彤云 API Key 后连接。' })
    if (id === 'wangdiantong') throw appError('INVALID_ARGUMENT', { message: WANGDIANTONG_CREDENTIALS_INVALID })
    if (id === 'mail-assistant') throw appError('INVALID_ARGUMENT', { message: MAIL_ASSISTANT_INVALID })
    try { await (await (await this.runtime()).provider(id)).connect(owner) }
    catch (error) { throw appError('INVALID_ARGUMENT', { message: id === 'cad-toolbox' && error instanceof ConnectorInputError
      ? error.message : '无法发起连接器授权，请检查网络和系统安全存储后重试。' }) }
  }
  async disconnect(id: ConnectorId): Promise<void> { const owner = requireScope(this.scope); await (await (await this.runtime()).provider(id)).disconnect(owner) }
  async resumeWecom(): Promise<void> {
    const owner = this.scope.currentScope()
    if (!owner) return
    const provider = await (await this.runtime()).provider('wecom')
    await provider.resume?.(owner)
  }
  async configureWecom(input: import('../../src/shared/wecom-channel').WecomChannelAction): Promise<void> {
    const owner = requireScope(this.scope)
    const provider = await (await this.runtime()).provider('wecom')
    if (!provider.configureWecomChannel) throw appError('INVALID_STATE')
    try { await provider.configureWecomChannel(owner, input) }
    catch (error) { throw appError('INVALID_ARGUMENT', { message: error instanceof ConnectorInputError ? error.message : '企业微信会话操作未完成，请检查连接状态。' }) }
  }
  async connectDatabase(credentials: DatabaseCredentials): Promise<void> {
    const owner = requireScope(this.scope)
    const parsed = databaseCredentialsSchema.safeParse(credentials)
    if (!parsed.success) throw appError('INVALID_ARGUMENT', { message: '请检查数据库连接信息。' })
    try { await (await (await this.runtime()).provider('database')).connect(owner, parsed.data) }
    catch (error) {
      throw appError('INVALID_ARGUMENT', { message: error instanceof ConnectorInputError ? error.message : '无法启动数据库连接器，请联系平台管理员。' })
    }
  }
  async resolveDouyinShare(url: string): Promise<{ id: string }> {
    const owner = requireScope(this.scope)
    const id = await resolveDouyinShortLink(url).catch(() => {
      throw appError('NETWORK_ERROR', { message: '暂时无法连接抖音解析短链，请检查网络后重试。' })
    })
    const current = requireScope(this.scope)
    if (current.enterpriseId !== owner.enterpriseId || current.memberId !== owner.memberId) throw appError('AUTH_REQUIRED')
    if (!id) throw appError('INVALID_ARGUMENT', { message: '未能从短链识别抖音作品。请重新复制该作品的分享文案，或稍后重试。' })
    return { id }
  }
  async connectQQMail(credentials: QQMailCredentials): Promise<void> {
    const owner = requireScope(this.scope)
    const parsed = qqMailCredentialsSchema.safeParse(credentials)
    if (!parsed.success) throw appError('INVALID_ARGUMENT', { message: '请输入 QQ 邮箱地址和 16 位授权码。' })
    try { await (await (await this.runtime()).provider('qqmail')).connect(owner, parsed.data) }
    catch (error) { throw appError('INVALID_ARGUMENT', { message: error instanceof ConnectorInputError ? error.message : '无法保存邮箱连接，请检查系统安全存储后重试。' }) }
  }
  async binding(owner: TaskOwnerScope): Promise<ConnectorBinding | undefined> { return (await this.runtime()).binding(owner) }
  async bindingFor(id: ConnectorId, owner: TaskOwnerScope): Promise<ConnectorBinding | undefined> { return (await this.runtime()).bindingFor(id, owner) }
  async scheduledCatalog(owner: TaskOwnerScope, workspaceDir: string) { return (await this.runtime()).scheduledCatalog(owner, workspaceDir) }
  async withCachedTools(owner: TaskOwnerScope, catalog: ScheduledConnectorCatalog) { return (await this.runtime()).withCachedTools?.(owner, catalog) ?? catalog }
  async scheduledBinding(owner: TaskOwnerScope, entry: ScheduledConnectorEntry, signal: AbortSignal) {
    const binding = await (await this.runtime()).scheduledBinding?.(owner, entry, signal)
    if (!binding) throw new ScheduledConnectorError('unavailable')
    return binding
  }
  async connectMailAssistant(credentials: MailAssistantCredentials): Promise<void> {
    const owner = requireScope(this.scope)
    const parsed = mailAssistantCredentialsSchema.safeParse(credentials)
    if (!parsed.success) throw appError('INVALID_ARGUMENT', { message: MAIL_ASSISTANT_INVALID })
    try { await (await (await this.runtime()).provider('mail-assistant')).connect(owner, parsed.data) }
    catch (error) { throw appError('INVALID_ARGUMENT', { message: error instanceof ConnectorInputError ? error.message : '邮件助手连接失败，请联系平台管理员。' }) }
  }
  async connectGitHub(credentials: GitHubCredentials): Promise<void> {
    const owner = requireScope(this.scope)
    const parsed = gitHubCredentialsSchema.safeParse(credentials)
    if (!parsed.success) throw appError('INVALID_ARGUMENT', { message: '请输入有效的 GitHub 个人访问令牌并选择访问模式。' })
    try {
      const registry = await this.runtime()
      await (await registry.provider('github')).connect(owner, parsed.data)
      registry.warmCatalog?.('github', owner)
    }
    catch (error) { throw appError('INVALID_ARGUMENT', { message: error instanceof ConnectorInputError ? error.message : 'GitHub 连接失败，请检查网络和系统安全存储后重试。' }) }
  }
  async connectYutong(credentials: YutongCredentials): Promise<void> {
    const owner = requireScope(this.scope)
    const parsed = yutongCredentialsSchema.safeParse(credentials)
    if (!parsed.success) throw appError('INVALID_ARGUMENT', { message: '请输入有效的宇彤云 API Key。' })
    try {
      const registry = await this.runtime()
      await (await registry.provider('yutong')).connect(owner, parsed.data)
      registry.invalidateCatalog?.('yutong', owner)
    }
    catch (error) { throw appError('INVALID_ARGUMENT', { message: error instanceof ConnectorInputError ? error.message : '宇彤云连接失败，请检查网络、API Key 和 HTTP 服务后重试。' }) }
  }
  async connectWangdiantong(credentials: WangdiantongCredentials): Promise<void> {
    const owner = requireScope(this.scope)
    const parsed = wangdiantongCredentialsSchema.safeParse(credentials)
    if (!parsed.success) throw appError('INVALID_ARGUMENT', { message: WANGDIANTONG_CREDENTIALS_INVALID })
    try { await (await (await this.runtime()).provider('wangdiantong')).connect(owner, parsed.data) }
    catch (error) { throw appError('INVALID_ARGUMENT', { message: error instanceof ConnectorInputError ? error.message : '旺店通连接失败，请检查网络和系统安全存储。' }) }
  }
}
