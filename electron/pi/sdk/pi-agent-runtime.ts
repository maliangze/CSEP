import type { ModelRequestKind, ModelRequestProgress } from '../../domain/model-request-progress'

/** Maximum consecutive automatic retries; a successful SDK round resets the budget. */
export const MAX_RUN_AUTO_RETRIES = 5

export type PlanSubmission = { kind: 'submitted'; raw: string }
  | { kind: 'missing' | 'multiple' | 'unexpected' | 'incomplete' | 'unsupported' }

export interface PiAgentEvent {
  type: string
  data: unknown
  failure?: string
}

export interface PiAgentSession {
  getContextUsage?(): import('../../../src/shared/context-usage').ContextUsage | null
  setDiagnostics?(config: PiSessionDiagnostics): void
  setRequestPurpose?(purpose: string): void
  readonly sessionId: string
  readonly sessionFile: string | null
  /** Complete host-only reply for delivery validation; never forward it as an event or log field. */
  getSettledResponse?(): { text: string; stopReason?: string }
  getContextCheckpoint?(): string | null
  restoreContextCheckpoint?(checkpoint: string | null): Promise<void>
  preserveInterruptedTurnInContext?(checkpoint: string | null, partialText?: string): Promise<void>
  prompt(text: string, options?: { images?: readonly { type: 'image'; data: string; mimeType: string }[]; scriptSummary?: { jobId: string } }): Promise<void>
  abort(): Promise<void>
  subscribe(listener: (event: PiAgentEvent) => void): () => void
  dispose(): Promise<void>
}

/** Trusted host configuration only; never supplied by the model or renderer. */
export interface McpServerConfig {
  name: string
  transport:
    | { type: 'stdio'; command: string; args?: string[]; env?: Record<string, string>; cwd?: string }
    | { type: 'streamable-http'; url: string; headers?: Record<string, string> }
  /** Original MCP names. Empty or omitted means no tools are enabled. */
  enabledTools?: readonly string[]
  /** Explicit opt-in; server annotations never grant permission. */
  autoApproveTools?: readonly string[]
  timeoutMs?: number
}

export type PiSessionDiagnostics = Pick<PiAgentSessionConfig, 'runId' | 'taskTitle' | 'tracePhase' | 'nodeTitle' | 'modelTrace' | 'timing' | 'conversationProgress'>

export interface PiAgentSessionConfig {
  timing?: { taskId: string; modelRequests: number; modelMs: number; validationMs: number; validations: number;
    browserCalls: number; connectMs: number; connections: number; reuses: number; actionMs: number; downloadMs: number; publishMs: number; steps: number }
  /** Host-owned, conversation-scoped browser; never supplied through IPC. */
  browserOwner?: import('./pi-browser-owner').SharedBrowserOwner
  connectorBinding?: import('../../domain/connectors').ConnectorBinding
  scheduledConnectorCatalog?: import('../../../src/shared/scheduled-tasks').ScheduledConnectorCatalog
  resolveConnectorBindingFor?: (id: import('../../../src/shared/connectors').ConnectorId, signal?: AbortSignal) => Promise<import('../../domain/connectors').ConnectorBinding | undefined>
  modelTrace?: import('../../domain/model-trace').ModelTraceRecorder
  taskTitle?: string
  tracePhase?: string
  /** Enable the public progress timeline for interactive desktop conversations. */
  conversationProgress?: boolean
  nodeTitle?: string
  runId: string
  modelId: string
  /** Optional enterprise scope for verified gateway protocol caching. */
  enterpriseId?: string
  /** Optional explicit protocol(s) supplied by SEP server metadata (Tier 1 priority). */
  gatewayProtocol?: import('../../common/gateway-protocol-config').GatewayProtocol
  gatewayProtocols?: readonly import('../../common/gateway-protocol-config').GatewayProtocol[]
  vision?: boolean | null
  /** This tool-free prompt expects a JSON object; the adapter still requires verified gateway/model support. */
  jsonObjectResponse?: boolean
  /** Terminal wire-only submission. Never grant the agent an executable tool. */
  onPlanSubmission?: (submission: PlanSubmission) => void
  scheduledPlanSubmission?: boolean
  gatewayUrl: string
  workspaceDir: string
  agentDir: string
  sessionDir: string
  resumeSessionFile?: string
  additionalSkillPaths?: string[]
  systemPrompt?: string
  /** Keep the SDK base and employee-scoped Skills, without the old employee prompt override/appendix. */
  useNativeSystemPrompt?: boolean
  disableSkills?: boolean
  /** Host-only transform of the SDK-assembled prompt; preserves SDK resource loading. */
  transformSystemPrompt?: (systemPrompt: string) => string
  /** Enable trusted built-in common capabilities while keeping employee skills disabled. */
  enableCommonTools?: boolean
  mediaTools?: import('../../domain/media-tools').MediaHostTools
  videoTools?: import('../../domain/video-tools').VideoHostTools
  conversationAttachments?: import('../../domain/attachment-input').ConversationAttachmentReader
  workspaceXlsx?: import('../../domain/xlsx-analysis').RunXlsxQuery
  convertSpreadsheet?: import('../../domain/xlsx-analysis').ConvertSpreadsheet
  sendWechatFile?: import('../../runtime/conversation-wechat-files').SendWechatFile
  sendWechat?: import('../../runtime/wechat-outbound').SendWechat
  conversationSchedule?: import('./pi-conversation-schedule').ConversationScheduleTool
  conversationScheduleManagement?: import('../../../src/shared/scheduled-management').ConversationScheduleManagement
  localMedia?: import('../../domain/local-media-tools').LocalMediaTool
  /** Host-only conversation ID, bound after validating the conversation result directory. */
  browserArtifactTaskId?: string
  browserProfileScopeDir?: string
  browserWorkspace?: import('../../domain/browser-workspace').BrowserWorkspaceAgent
  employeeProfile?: import('../../domain/employee-profile').EmployeeProfile
  /** Host-owned instructions retained outside compacted conversation history. */
  fixedSystemPrompt?: string
  arrangementNodeId?: string
  /** Must durably record the attempt before resolving; failures must prevent provider I/O. */
  onModelRequest?: (kind: ModelRequestKind) => Promise<ModelRequestProgress>
  /** Controls prompt text only; request counting, persistence and logs remain enabled. */
  modelRequestAwareness?: boolean
  mcpServers?: readonly McpServerConfig[]
  getAccessToken: () => Promise<string>
  authorizeTool: (request: Pick<import('../../../src/shared/types').ToolAuthorizationRequest, 'toolName' | 'input' | 'registeredTool' | 'summary' | 'toolCallId'>,
    detection?: import('../../domain/browser-handoff').BrowserHandoffDetection) => Promise<boolean>
  reportPolicyEvent?: (type: string, data: unknown) => Promise<void> | void
  scheduledTools?: import('../../domain/connectors').ScheduledToolExecution
  /** 任务级策略；缺省表示兼容旧的普通任务审批行为。 */
  toolPolicy?: import('../../../pi-extension/guard').ToolPolicy
  /** Host-owned, resolved delivery paths for this scheduled node only. */
  scheduledTextDeliverables?: readonly import('../../domain/arrangement-delivery').ScheduledTextDeliverable[]
  scheduledConnectorDeliverables?: readonly { id: string; path: string }[]
  scheduledBrowserPaths?: readonly string[]
  registerWrittenFile?: (path: string, external?: import('../../../src/shared/result-files').ExternalResultReceipt) => Promise<void>
  registerCloudDocument?: (document: import('../../../src/shared/cloud-document-result').CloudDocumentResult, signal?: AbortSignal) => Promise<void>
  /** Host publisher only. Never expose either callback as a model tool. */
  beginNativeDelivery?: (callId: string) => Promise<(installedPath: string) => Promise<void>>
  /** Test harness only; not populated by production bootstrap. */
  nativeExecutionFixture?: import('../../domain/native-execution-fixture').NativeExecutionFixture
  /** A host-bound backend for this chat turn; never deserialized from tool input. */
  executePython?: import('../../runtime/conversation-script-runtime').ConversationScriptExecution
  executePowerShell?: PiAgentSessionConfig['executePython']
  scriptLifetime?: { signal: AbortSignal; assertCurrent: () => void }
  scriptTimeout?: { remainingScheduledTime?: () => number }
  scriptJobs?: import('../../runtime/scoped-script-jobs').ScriptJobWork
  scriptPublication?: import('../../runtime/scoped-script-jobs').ScriptJobPublication
  summarizeScriptJob?: NonNullable<import('../../runtime/script-job-manager').ScriptJobRequest['summarize']>
  pythonExportStateDir?: string
  /** Host-only: no local resource discovery, tools, attachments or disk session recovery. */
  isolatedTextOnly?: boolean
  isolatedImageInput?: boolean
  /** Revalidate a host-bound conversation turn before dispatching a tool. */
  assertToolCurrent?: () => void
  requireConnectorApproval?: boolean
  /** Host grant: opt into only managed workspace tools in an otherwise isolated session. */
  isolatedWorkspace?: { signal: AbortSignal; assertCurrent(): void; allowWorkspaceWritesWithoutApproval?: boolean }
  /** Planner-only escape hatch: do not advertise any Pi tools. */
  disableTools?: boolean
  disablePython?: boolean
}

export interface PiAgentRuntime {
  createSession(config: PiAgentSessionConfig): Promise<PiAgentSession>
}
