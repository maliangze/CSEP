import type { ConnectorCredentials, ConnectorId, ConnectorState } from '../../src/shared/connectors'
import type { ToolApprovalSummary } from '../../src/shared/tool-approval'
import type { ScheduledDeliveryReceipt } from '../../src/shared/scheduled-tasks'
import type { TaskOwnerScope } from '../data/scope-path'

export class ConnectorInputError extends Error {
  constructor(message: string) { super(message); this.name = 'ConnectorInputError' }
}

/** WeCom accepts an exact dotted method as a single argv item. */
export function connectorCommandMinArgs(id: ConnectorId): number { return id === 'wecom' ? 1 : 2 }

// Published read contracts on the built-in Yutong HTTP endpoint. Generic write
// calls and future tools require their own verified effect classification.
export const YUTONG_READ_ONLY_TOOLS = [
  'whoAmI', 'askDataQuestion', 'listDepartments', 'findUserByPhone',
  'listTables', 'describeTable', 'businessGlossary', 'runReadOnlySql',
  'callBusinessApi', 'queryDepartments', 'queryOpenData',
] as const

export type ScheduledConnectorFailure = 'unavailable' | 'authorization-changed' | 'cancelled'
export const SCHEDULED_CONNECTOR_PREPARE_MS = 5_000
export class ScheduledConnectorError extends ConnectorInputError {
  constructor(readonly reason: ScheduledConnectorFailure) {
    super({ unavailable: '连接器暂时不可用，本次未执行，可稍后重试。',
      'authorization-changed': '连接器账号、授权或配置版本已变化，版本不匹配或缺少可信快照；本次未执行，请重新确认定时任务。',
      cancelled: '本次定时任务已停止，未调用连接器。' }[reason])
  }
}

export interface LocalConnectorAuthorization {
  revision: string
  /** Provider identity when known; otherwise the persisted authorization generation identifies the account. */
  account?: string
  command?: Pick<ConnectorCommandBinding, 'id' | 'name' | 'instructions'>
  remote?: true
  remoteTools?: readonly { serverName: string; names: readonly string[] }[]
}

export interface ConnectorStdioServer {
  name: string
  transport: { type: 'stdio'; command: string; args: string[]; env?: Record<string, string>; cwd?: string }
  enabledTools: string[]
  timeoutMs: number
}

export interface ConnectorBinding {
  revision: string
  servers: readonly { name: string; transport: { type: 'streamable-http'; url: string }; enabledTools: string[] }[]
  remoteReadOnlyTools?: Readonly<Record<string, readonly string[]>>
  /** Recheck authorization-time contracts before using dynamically granted read-only behavior. */
  verifyRemoteTool?: Readonly<Record<string, (tool: { name: string; inputSchema: unknown; annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean } }) => boolean>>
  isAuthorizationCurrent?(): boolean
  /** Host-defined translations of service-specific business errors in MCP results. */
  remoteToolErrors?: Readonly<Record<string, (result: unknown) => string | undefined>>
  /** Exact plaintext endpoint exceptions supplied only by built-in host connectors. */
  remotePlainHttpEndpoints?: Readonly<Record<string, string>>
  remoteDeliveryReceipts?: Readonly<Record<string, Readonly<Record<string, (input: unknown, result: unknown) => ScheduledDeliveryReceipt | undefined>>>>
  fetch: typeof fetch
  commands?: readonly ConnectorCommandBinding[]
  scheduled?: {
    assertCurrent(): Promise<void>
    directory(signal: AbortSignal): Promise<import('../../src/shared/scheduled-tasks').ScheduledConnectorTool[]>
  }
}
export interface ConnectorCatalogSnapshot {
  revision: string | null
  catalog: import('../../src/shared/scheduled-tasks').ScheduledConnectorCatalog
}
export interface ConnectorCommandBinding {
  id: ConnectorId
  name: string
  requiresWorkspaceOutput?: boolean
  optionalWorkspaceOutput?: boolean
  instructions: { reference: string; schema: string; execute: string }
  reference(path: string, signal?: AbortSignal): Promise<string>
  schema(path: string, signal?: AbortSignal): Promise<ConnectorCommandResult>
  evaluateCommand?(args: string[]): ConnectorCommandDecision | undefined
  isScheduledReadOnly?(args: string[]): boolean
  scheduledOperation?(args: string[]): ScheduledExternalOperation | undefined
  execute(args: string[], workspaceDir: string, signal?: AbortSignal, scheduled?: true, output?: ConnectorWorkspaceOutput, files?: ConnectorFileReader): Promise<ConnectorCommandResult>
}
/** Host-bound file access; a connector never grants itself local read permissions. */
export interface ConnectorFileReader {
  read(path: string, maxBytes: number, signal: AbortSignal): Promise<{ path: string; bytes: Buffer; displayName?: string }>
}
export interface ConnectorWorkspaceOutput {
  readonly plannedFilenames?: readonly string[]
  publish(filename: string, bytes: Uint8Array, signal: AbortSignal): Promise<{ path: string; registered: boolean }>
  publishPlanned?(id: string, bytes: Uint8Array, signal: AbortSignal): Promise<{ path: string; registered: boolean }>
}
export interface ScheduledExternalOperation {
  identity: readonly unknown[]; target?: string
  /** A successful remote response can prove a matching planned query while retaining submission tracking. */
  recordSuccessfulQuery?: true
  action?: string
  wechatItem?: import('./scheduled-wechat-delivery').ScheduledWechatItem
  // Set only by an adapter that has verified both the destination and the actual payload.
  replayIdentity?: readonly string[]
  // Trusted adapters mark independent message deliveries as scoped to one scheduled occurrence.
  occurrenceScoped?: true
  dingTalkAction?: import('../../src/shared/scheduled-tasks').ScheduledOperation['dingTalkAction']
  localAttachmentPath?: string
  readDiagnostic?: true
  // A trusted client adapter may identify a diagnostic rejected before submission.
  // This is not inferred from tool names, model input, or a generic read-only flag.
  diagnostic?: true
}
export interface ScheduledToolExecution {
  recordQuery?(tool: string, action: string | undefined, result: ConnectorCommandResult, signal?: AbortSignal): Promise<void>
  isActive?(signal?: AbortSignal): Promise<boolean>
  canSendWechat?(signal?: AbortSignal, item?: import('./scheduled-wechat-delivery').ScheduledWechatItem): Promise<boolean>
  recordBlocked?(tool: string, reason: NonNullable<import('../../src/shared/scheduled-tasks').ScheduledOperation['reason']>, browserHttpStatus?: number): Promise<void>
  issue(workCompleted?: boolean): Promise<import('../../src/shared/scheduled-tasks').ScheduledIssue | undefined>
  submit(tool: string, operation: ScheduledExternalOperation, signal: AbortSignal | undefined,
    invoke: () => Promise<ConnectorCommandResult>): Promise<ConnectorCommandResult>
}
export type BindScheduledTools = (scope: TaskOwnerScope, origin: import('../../src/shared/scheduled-tasks').ScheduledOrigin,
  taskId: string, planHash: string) => ScheduledToolExecution
export type ConnectorCommandDecision = { kind: 'read' } | { kind: 'approval'; summary: ToolApprovalSummary }
export interface ConnectorCommandResult {
  text: string; isError: boolean; executionUncertain?: true; notExecuted?: true
  failureMessage?: string
  connectorFailure?: ScheduledConnectorFailure
  cloudDocument?: import('../../src/shared/cloud-document-result').CloudDocumentResult
  scheduledReason?: import('../../src/shared/scheduled-tasks').ScheduledOperation['reason']
  delivery?: ScheduledDeliveryReceipt
  scheduledAttachmentSha256?: string
}
export interface ConnectorRegistryPort {
  provider(id: ConnectorId): Promise<ConnectorRuntimePort>
  binding(scope: TaskOwnerScope): Promise<ConnectorBinding | undefined>
  bindingFor(id: ConnectorId, scope: TaskOwnerScope): Promise<ConnectorBinding | undefined>
  scheduledCatalog(scope: TaskOwnerScope, workspaceDir: string): Promise<ConnectorCatalogSnapshot>
  scheduledBinding?(scope: TaskOwnerScope, entry: import('../../src/shared/scheduled-tasks').ScheduledConnectorEntry, signal: AbortSignal): Promise<ConnectorBinding>
  withCachedTools?(scope: TaskOwnerScope, catalog: import('../../src/shared/scheduled-tasks').ScheduledConnectorCatalog): import('../../src/shared/scheduled-tasks').ScheduledConnectorCatalog
  warmCatalog?(id: ConnectorId, scope: TaskOwnerScope): void
  invalidateCatalog?(id: ConnectorId, scope: TaskOwnerScope): void
  cancel(): void
}
export interface ConnectorRuntimePort {
  state(scope: TaskOwnerScope): Promise<ConnectorState>
  connect(scope: TaskOwnerScope, credentials?: ConnectorCredentials): Promise<void>
  disconnect(scope: TaskOwnerScope): Promise<void>
  binding(scope: TaskOwnerScope, preparation?: AbortSignal): Promise<ConnectorBinding | undefined>
  localAuthorization?(scope: TaskOwnerScope): Promise<LocalConnectorAuthorization | undefined>
  /** Existing non-interactive work only. Never starts a connection or waits for OAuth/QR input. */
  pendingRecovery?(scope: TaskOwnerScope, remote?: boolean): Promise<unknown> | undefined
  authorizationInvalid?(scope: TaskOwnerScope, revision: string, remote?: boolean): boolean
  resume?(scope: TaskOwnerScope): Promise<void>
  configureWecomChannel?(scope: TaskOwnerScope, input: import('../../src/shared/wecom-channel').WecomChannelAction): Promise<void>
  cancel(): void
}
