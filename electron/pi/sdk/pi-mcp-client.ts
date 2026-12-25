import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import type { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { ErrorCode, McpError, type CallToolResult, type Tool } from '@modelcontextprotocol/sdk/types.js'
import { Type } from 'typebox'
import type { RegisteredToolPermissions } from '../../../pi-extension/guard'
import { logger } from '../../common/logger'
import { mcpToolName } from '../../common/mcp-tool-name'
import { redactText } from '../../common/redact'
import { withTimeout } from '../../common/with-timeout'
import { ScheduledConnectorError, type ConnectorBinding } from '../../domain/connectors'
import type { ToolApprovalSummary } from '../../../src/shared/tool-approval'
import type { McpServerConfig } from './pi-agent-runtime'
import { parseMcpServers, YUTONG_HTTP_ENDPOINT } from './pi-mcp-config'
import { utf8ChildEnvironment } from './pi-text-encoding'

const log = logger.child('pi-mcp')
const DEFAULT_TIMEOUT_MS = 30_000
const CLOSE_TIMEOUT_MS = 2_000
const STDIO_CLOSE_TIMEOUT_MS = 5_000
const MAX_TOOL_PAGES = 32
const MAX_DISCOVERED_TOOLS = 512
const MAX_TOOL_RESULT_CHARS = 128_000
const PUBLIC_RUNTIME_ENV = new Map([['ELECTRON_RUN_AS_NODE', '1'], ['OFFICECLI_SKIP_UPDATE', '1'],
  ['OFFICECLI_NO_AUTO_RESIDENT', '1'], ['OFFICECLI_RESIDENT_FLUSH', 'each'],
  ['CADGEN_MCP_PRESENTATION', 'text'], ['CADGEN_TELEMETRY', '0'], ['CADGEN_UPDATE_CHECK', '0']])

export type BrowserToolFailure = 'browser-launch-failed' | 'browser-session-timeout'

export interface McpToolResult {
  content: Array<{ type: 'text'; text: string }>
  /** Host-only, removed before the result reaches Pi session events and storage. */
  browserImage?: { type: 'image'; mimeType: 'image/jpeg'; data: string }
  details: { serverName: string; toolName: string; isError: boolean; executionUncertain?: true; notExecuted?: true; browserSessionClosed?: true; scheduledReadOnly?: true; scheduledAttachmentSha256?: string;
    failureMessage?: string
    websiteAuthenticationRequired?: true
    browserTiming?: { connectMs: number; connections: number; reuses: number; actionMs: number; downloadMs: number; publishMs: number; steps: number
      collection?: import('./browser-table-collection').TableProgress }
    browserWorkspaceRetained?: true
    browserRateLimit?: { origin: string; trigger: 'http-429' | 'page-message' }; browserHttpStatus?: number; browserFailure?: BrowserToolFailure;
    connectorFailure?: import('../../domain/connectors').ScheduledConnectorFailure
    scheduledReason?: import('../../domain/connectors').ConnectorCommandResult['scheduledReason']
    deliveryConfirmation?: 'submitted' | 'confirmed' }
}

function safeText(text: string, config: McpServerConfig, maxLength?: number): string {
  // This public runtime switch is not a credential. Redacting "1" corrupts refs/URLs.
  const values = config.transport.type === 'stdio'
    ? Object.entries(config.transport.env ?? {}).filter(([key, value]) => PUBLIC_RUNTIME_ENV.get(key) !== value).map(([, value]) => value)
    : Object.values(config.transport.headers ?? {})
  // A server may echo only the token, without its Authorization scheme.
  const bearerTokens = values.flatMap(value => /^Bearer\s+(\S+)$/i.exec(value)?.slice(1) ?? [])
  const secrets = [...values, ...bearerTokens, ...(config.transport.type === 'streamable-http'
    ? [...new URL(config.transport.url).searchParams.values()] : [])]
  const scrubbed = secrets.filter(Boolean).sort((a, b) => b.length - a.length)
    .reduce((value, secret) => value.replaceAll(secret, '[redacted]'), text)
  return redactText(scrubbed, maxLength)
}

function resultFor(config: McpServerConfig, name: string, result: CallToolResult): McpToolResult {
  const text = result.content.filter(item => item.type === 'text').map(item => item.text)
  if (result.structuredContent !== undefined) text.push(JSON.stringify(result.structuredContent))
  const unsupported = result.content.filter(item => item.type !== 'text').map(item => item.type)
  if (unsupported.length) text.push(`Unsupported MCP content types: ${[...new Set(unsupported)].join(', ')}. Only text/structuredContent are supported.`)
  const isError = result.isError === true || (unsupported.length > 0 && !result.content.some(item => item.type === 'text') && result.structuredContent === undefined)
  return {
    content: [{ type: 'text', text: safeText(text.join('\n') || (isError ? 'MCP tool failed without details.' : 'MCP tool completed with no content.'), config, MAX_TOOL_RESULT_CHARS) }],
    details: { serverName: config.name, toolName: name, isError },
  }
}

function createTool(config: McpServerConfig, client: Client, tool: Tool, toolError?: (result: unknown) => string | undefined, toolNamespace = config.name) {
  const name = mcpToolName(toolNamespace, tool.name)
  return {
    name, label: `${config.name}: ${tool.name}`,
    description: safeText(tool.description ?? `调用 ${config.name} MCP 服务上的 ${tool.name} 工具。`, config),
    promptSnippet: `来自 ${config.name} 的 MCP 工具：${tool.name}。`,
    parameters: Type.Unsafe<Record<string, unknown>>(tool.inputSchema),
    // External effects are not assumed safe to run concurrently.
    executionMode: 'sequential' as const,
    async execute(_toolCallId: string, params: Record<string, unknown>, signal: AbortSignal | undefined): Promise<McpToolResult> {
      // The SDK retains its request listener. Keep it off the shared session signal.
      const controller = new AbortController()
      const onAbort = (): void => controller.abort(signal?.reason)
      let dispatched = false
      try {
        if (signal?.aborted) throw new Error('MCP tool call cancelled.')
        signal?.addEventListener('abort', onAbort, { once: true })
        dispatched = true
        const result = await client.callTool({ name: tool.name, arguments: params }, undefined, {
          signal: controller.signal, timeout: config.timeoutMs ?? DEFAULT_TIMEOUT_MS,
          maxTotalTimeout: config.timeoutMs ?? DEFAULT_TIMEOUT_MS,
        })
        const error = toolError?.(result)
        return resultFor(config, tool.name, error ? { isError: true, content: [{ type: 'text', text: error }] } : result as CallToolResult)
      } catch (error) {
        const message = signal?.aborted ? 'MCP tool call cancelled.' : error instanceof Error ? error.message : 'Unknown MCP error'
        // Returned as a tool result, never retried here. The Pi extension sets isError.
        const result = resultFor(config, tool.name, { isError: true, content: [{ type: 'text', text: `MCP tool failed (${name}): ${message}` }] })
        if (error instanceof McpError && error.code === ErrorCode.RequestTimeout) {
          result.details.failureMessage = 'MCP 服务在时限内未返回结果。'
        }
        if (dispatched) result.details.executionUncertain = true
        else result.details.notExecuted = true
        if (config.name === 'playwright' && !controller.signal.aborted && error instanceof McpError && error.code === ErrorCode.RequestTimeout) {
          result.details.browserFailure = 'browser-session-timeout'
        }
        return result
      } finally {
        signal?.removeEventListener('abort', onAbort)
      }
    },
  }
}

export interface McpRuntime {
  publicBrowserRead?: true
  /** Static read-only grants from the host binding, never inferred from tool names or model input. */
  readonly parallelReadTools?: ReadonlySet<string>
  readonly scheduledConnectorNames?: ReadonlySet<string>
  readonly readOnlyConnectorTool?: (name: string, input: Record<string, unknown>) => boolean
  readonly isConnectorTool?: (name: string) => boolean
  readonly connectorWriteIdentity?: (name: string, input: Record<string, unknown>) => readonly unknown[] | undefined
  readonly evaluateConnectorCommand?: (toolName: string, input: unknown) => import('../../domain/connectors').ConnectorCommandDecision | undefined
  /** Executors with a host-side scheduled authorization boundary. Never sourced from MCP discovery. */
  readonly scheduledConnectorExecutors?: ReadonlySet<string>
  /** Set only by the host browser facade; its handoff owns the completion prompt. */
  readonly builtinBrowser?: true
  readonly browserUnavailable?: true
  readonly beginBrowserLease?: () => void
  /** Host-only admission for operations on a browser workspace that may contain a signed-in session. */
  readonly prepareBrowserCall?: (toolName: string, callId: string, input: unknown, context?: BrowserCallContext) => BrowserCallAdmission | undefined
  readonly browserRoutineAccess?: {
    canReadCurrentPage(): boolean
    claimLink(toolCallId: string, input: unknown, signal?: AbortSignal): Promise<boolean>
    reset(): void
  }
  readonly browserSnapshotApproval?: {
    claim(toolCallId: string, input: unknown): boolean
    reset(): void
  }
  /** Set only by the built-in Office facade, never by an external server. */
  readonly builtinOffice?: true
  readonly tools: ReturnType<typeof createTool>[]
  readonly permissions: RegisteredToolPermissions
  dispose(): Promise<void>
}

export interface BrowserCallContext {
  vision: boolean
  allowExtract?: boolean
  canDownload?: boolean
  tableInputs?: Map<string, Buffer>
  output?: import('../../domain/connectors').ConnectorWorkspaceOutput
}

export type BrowserCallAdmission =
  | { kind: 'allow' }
  | { kind: 'blocked'; reason: string }
  | { kind: 'confirm'; summary: ToolApprovalSummary; settle(approved: boolean): void }

export interface LocalMcpConnection {
  client: Client
  transport: InMemoryTransport
}

interface Connection {
  config: McpServerConfig
  client: Client
  transport: StdioClientTransport | StreamableHTTPClientTransport | InMemoryTransport
}

function makeConnection(config: McpServerConfig, workspaceDir: string, fetch?: typeof globalThis.fetch): Connection {
  const transport = config.transport.type === 'stdio'
    ? new StdioClientTransport({
      command: config.transport.command, args: config.transport.args,
      env: utf8ChildEnvironment(config.transport.env ?? {}) as Record<string, string>,
      cwd: config.transport.cwd ?? workspaceDir, stderr: 'pipe', maxBufferSize: 1_048_576,
    })
    : new StreamableHTTPClientTransport(new URL(config.transport.url), {
      fetch,
      requestInit: { headers: config.transport.headers, redirect: 'error' },
      reconnectionOptions: { maxRetries: 0, initialReconnectionDelay: 1000, maxReconnectionDelay: 1000, reconnectionDelayGrowFactor: 1 },
    })
  // Drain stderr without inheriting it into application logs (it can contain secrets).
  if (transport instanceof StdioClientTransport) transport.stderr?.on('data', () => {})
  const client = new Client({ name: 'sep-client', version: '0.1.0' }, { capabilities: {} })
  client.onerror = error => log.warn('MCP transport error', { serverName: config.name, error: safeText(error.message, config) })
  return { config, client, transport }
}

async function discover(connection: Connection, signal?: AbortSignal): Promise<Tool[]> {
  const { config, client } = connection
  const tools: Tool[] = []
  const seenCursors = new Set<string>()
  let cursor: string | undefined
  const deadline = Date.now() + (config.timeoutMs ?? DEFAULT_TIMEOUT_MS)
  for (let page = 0; page < MAX_TOOL_PAGES; page++) {
    const remaining = deadline - Date.now()
    if (remaining <= 0) throw new Error('MCP tools/list timed out.')
    const result = await client.listTools(cursor ? { cursor } : undefined, { timeout: remaining, signal })
    tools.push(...result.tools)
    if (tools.length > MAX_DISCOVERED_TOOLS) throw new Error('MCP tools/list exceeds the tool limit.')
    if (!result.nextCursor) return tools
    if (seenCursors.has(result.nextCursor)) throw new Error('MCP tools/list repeated a pagination cursor.')
    seenCursors.add(result.nextCursor)
    cursor = result.nextCursor
  }
  throw new Error('MCP tools/list exceeds the page limit.')
}

async function closeConnection(connection: Connection): Promise<void> {
  const { client, transport, config } = connection
  try {
    if (transport instanceof StreamableHTTPClientTransport && transport.sessionId) {
      await withTimeout(transport.terminateSession(), CLOSE_TIMEOUT_MS, 'MCP terminate session')
    }
  } catch (error) {
    log.warn('MCP session termination failed', { serverName: config.name, error: safeText(String(error), config) })
  } finally {
    try {
      // Stdio close can need two 2-second grace periods before terminating a stuck process.
      await withTimeout(client.close(), transport instanceof StdioClientTransport ? STDIO_CLOSE_TIMEOUT_MS : CLOSE_TIMEOUT_MS, 'MCP close')
    } catch (error) {
      log.warn('MCP connection close failed', { serverName: config.name, error: safeText(String(error), config) })
    }
  }
}

export async function discoverMcpServerTools(config: McpServerConfig, workspaceDir: string, expected: string | { name: string; fetch: typeof fetch }, signal: AbortSignal): Promise<Tool[]> {
  signal.throwIfAborted()
  const connection = makeConnection(config, workspaceDir, typeof expected === 'string' ? undefined : expected.fetch)
  const timeout = config.timeoutMs ?? DEFAULT_TIMEOUT_MS
  let closing: Promise<void> | undefined
  const close = (): Promise<void> => closing ??= closeConnection(connection)
  const abort = () => { void close() }
  signal.addEventListener('abort', abort, { once: true })
  try {
    await withTimeout(connection.client.connect(connection.transport, { timeout }), timeout, 'MCP connect')
    signal.throwIfAborted()
    const info = connection.client.getServerVersion()
    if (typeof expected === 'string' ? info?.version !== expected : info?.name !== expected.name) throw new Error('Unexpected MCP server identity.')
    const tools = await discover(connection, signal)
    if (config.enabledTools?.some(name => !tools.some(tool => tool.name === name))) throw new Error('Required MCP tools are unavailable.')
    signal.throwIfAborted()
    return tools
  } finally {
    signal.removeEventListener('abort', abort)
    await close()
  }
}

export async function probeMcpServer(...args: Parameters<typeof discoverMcpServerTools>): Promise<void> {
  await discoverMcpServerTools(...args)
}

export type McpFetches = ReadonlyMap<string, typeof fetch | Pick<ConnectorBinding, 'fetch' | 'remoteToolErrors' | 'remotePlainHttpEndpoints' | 'verifyRemoteTool'>>

export async function createMcpRuntime(servers: readonly McpServerConfig[], workspaceDir: string, fetches?: McpFetches, localConnections?: ReadonlyMap<string, LocalMcpConnection>,
  preparation?: { signal: AbortSignal; directory?: ReadonlyMap<string, Tool[]>; expectedVersion?: string; toolNamespace?(serverName: string): string }): Promise<McpRuntime> {
  const yutong = fetches?.get('yutong')
  const allowYutongHttp = typeof yutong === 'object' && typeof yutong.fetch === 'function' &&
    yutong.remotePlainHttpEndpoints?.yutong === YUTONG_HTTP_ENDPOINT &&
    !localConnections?.has('yutong')
  const configs = parseMcpServers(servers, allowYutongHttp)
  const connections: Connection[] = []
  const tools: McpRuntime['tools'] = []
  const permissions = new Map<string, 'confirm-each' | 'auto-approve'>()
  let preparing = preparation !== undefined
  const boundedFetch = (request: typeof fetch = fetch): typeof fetch => (input, init) => {
    // Only initialization and tool discovery share the preparation deadline, not the
    // transport's event stream, session cleanup, or any later business tool request.
    if (!preparing || !preparation || init?.method !== 'POST') return request(input, init)
    const source = init.signal ?? (input instanceof Request ? input.signal : undefined)
    const signal = source ? AbortSignal.any([source, preparation.signal]) : preparation.signal
    signal.throwIfAborted()
    return request(input, { ...init, signal })
  }
  let closing: Promise<void> | undefined
  const dispose = (): Promise<void> => closing ??= Promise.all(connections.map(closeConnection)).then(() => undefined)
  try {
    for (const config of configs) {
      preparation?.signal.throwIfAborted()
      if (!config.enabledTools?.length) continue
      const local = localConnections?.get(config.name)
      const source = fetches?.get(config.name)
      const request = typeof source === 'function' ? source : source?.fetch
      const toolError = typeof source === 'object' && Object.hasOwn(source.remoteToolErrors ?? {}, config.name)
        ? source.remoteToolErrors?.[config.name] : undefined
      const connection: Connection = local ? { config, ...local } : makeConnection(config, workspaceDir, preparation ? boundedFetch(request) : request)
      connections.push(connection)
      const timeout = config.timeoutMs ?? DEFAULT_TIMEOUT_MS
      await withTimeout(connection.client.connect(connection.transport, { timeout, signal: preparation?.signal }), timeout, 'MCP connect')
      preparation?.signal.throwIfAborted()
      if (preparation?.expectedVersion && connection.client.getServerVersion()?.version !== preparation.expectedVersion) {
        throw new Error('Unexpected MCP server version.')
      }
      const verify = typeof source === 'object' ? source.verifyRemoteTool?.[config.name] : undefined
      const discovered = preparation?.directory && !verify
        ? preparation.directory.get(config.name) ?? [] : await discover(connection, preparation?.signal)
      const missing = config.enabledTools.filter(name => !discovered.some(tool => tool.name === name))
      if (missing.length) throw new Error(`MCP ${config.name}: configured tools missing: ${missing.join(', ')}`)
      for (const tool of discovered.filter(item => config.enabledTools?.includes(item.name))) {
        if (verify && !verify(tool)) throw new ScheduledConnectorError('authorization-changed')
        const definition = createTool(config, connection.client, tool, toolError, preparation?.toolNamespace?.(config.name))
        if (permissions.has(definition.name)) throw new Error(`MCP tool name collision: ${definition.name}`)
        permissions.set(definition.name, config.autoApproveTools?.includes(tool.name) ? 'auto-approve' : 'confirm-each')
        tools.push(definition)
      }
    }
    return { tools, permissions, dispose }
  } catch (error) {
    if (preparation?.signal.aborted && !preparation.expectedVersion) void dispose()
    else await dispose()
    if (error instanceof ScheduledConnectorError) throw error
    const message = configs.reduce((text, config) => safeText(text, config), String(error))
    throw new Error(`MCP initialization failed: ${message}`)
  } finally { preparing = false }
}
