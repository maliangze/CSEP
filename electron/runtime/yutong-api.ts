import { createHash } from 'node:crypto'
import { z } from 'zod'
import type { YutongCredentials } from '../../src/shared/connectors'
import { ConnectorInputError } from '../domain/connectors'
import { discoverMcpServerTools } from '../pi/sdk/pi-mcp-client'
import { mcpToolNamesSchema, YUTONG_HTTP_ENDPOINT } from '../pi/sdk/pi-mcp-config'

// The integration document specifies plain HTTP. The employee Key is visible to network observers.
export const YUTONG_ENDPOINT = YUTONG_HTTP_ENDPOINT
export function yutongServer(enabledTools: string[] = []) {
  return { name: 'yutong', transport: { type: 'streamable-http' as const, url: YUTONG_ENDPOINT }, enabledTools }
}

export const yutongToolNamesSchema = mcpToolNamesSchema.refine(names => new Set(names).size === names.length)
const envelope = z.object({
  structuredContent: z.unknown().optional(),
  content: z.array(z.object({ type: z.string(), text: z.string().optional() })).optional(),
})
const failure = z.object({ success: z.literal(false), code: z.string().optional() })

export function yutongToolError(value: unknown): string | undefined {
  const response = envelope.safeParse(value)
  if (!response.success) return undefined
  const { structuredContent, content } = response.data
  const payloads: unknown[] = [structuredContent]
  for (const item of content ?? []) {
    if (item.type !== 'text' || !item.text) continue
    try { payloads.push(JSON.parse(item.text)) } catch { /* MCP can also return plain text. */ }
  }
  for (const payload of payloads) {
    const denied = failure.safeParse(payload)
    if (!denied.success) continue
    if (denied.data.code === 'FORBIDDEN') return '宇彤云 API Key 缺少工具所需权限，请联系管理员。'
    if (denied.data.code === 'TENANT_REQUIRED') return '宇彤云员工尚未绑定租户，请联系管理员。'
    return '宇彤云工具执行失败，请联系平台管理员。'
  }
}

export function yutongHttpFailure(status: number, retryAfter?: string | null): ConnectorInputError {
  const seconds = retryAfter && /^\d{1,5}$/.test(retryAfter) ? Number(retryAfter) : undefined
  return new ConnectorInputError(status === 401 ? '宇彤云 API Key 无效或已吊销，请重新连接。'
    : status === 403 ? '宇彤云拒绝访问，请联系管理员检查员工权限。'
    : status === 429 ? `宇彤云请求过于频繁，请${seconds ? `在 ${seconds} 秒后` : '稍后'}重试。`
    : '宇彤云服务暂时不可用，请联系平台管理员。')
}

export function yutongMcpFetch(credentials: YutongCredentials, signal: AbortSignal, request: typeof fetch): typeof fetch {
  return async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input))
    if (url.href !== YUTONG_ENDPOINT) throw new ConnectorInputError('宇彤云请求地址无效。')
    const source = init?.signal ?? (input instanceof Request ? input.signal : undefined)
    const combined = AbortSignal.any([signal, AbortSignal.timeout(60000), ...(source ? [source] : [])])
    combined.throwIfAborted()
    const headers = new Headers(input instanceof Request ? input.headers : undefined)
    new Headers(init?.headers).forEach((value, name) => headers.set(name, value))
    headers.delete('Cookie'); headers.delete('Authorization'); headers.delete('Proxy-Authorization')
    headers.set('X-API-Key', credentials.apiKey)
    let response: Response
    try { response = await request(input, { ...init, headers, redirect: 'error', credentials: 'omit', signal: combined }) }
    catch { throw new ConnectorInputError('宇彤云 HTTP 请求失败，请检查网络后重试。') }
    if (!response.ok && response.status !== 401 && response.status !== 405) {
      await response.body?.cancel()
      throw yutongHttpFailure(response.status, response.headers.get('Retry-After'))
    }
    return response
  }
}

export const yutongToolSnapshotSchema = z.array(z.object({
  name: z.string().min(1).max(128),
  effect: z.enum(['read', 'external', 'unknown']),
  definition: z.string().regex(/^[a-f0-9]{64}$/),
})).max(128).refine(tools => new Set(tools.map(tool => tool.name)).size === tools.length)

type YutongToolSnapshot = z.infer<typeof yutongToolSnapshotSchema>[number]

export function yutongToolDefinition(tool: { name: string; inputSchema: unknown; annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean } }): YutongToolSnapshot {
  const { readOnlyHint, destructiveHint } = tool.annotations ?? {}
  const effect = destructiveHint === true || readOnlyHint === false ? 'external' : readOnlyHint === true ? 'read' : 'unknown'
  const definition = createHash('sha256').update(JSON.stringify([tool.inputSchema, effect])).digest('hex')
  return { name: tool.name, effect, definition }
}

export async function discoverYutongTools(authenticated: typeof fetch, signal: AbortSignal): Promise<YutongToolSnapshot[]> {
  const tools = await discoverMcpServerTools(yutongServer(), '.', { name: 'yutong-open', fetch: async (input, init) => {
    const response = await authenticated(input, init)
    if (response.status === 401) { await response.body?.cancel(); throw yutongHttpFailure(401) }
    return response
  } }, signal)
  const snapshot = yutongToolSnapshotSchema.safeParse(tools.map(yutongToolDefinition))
  if (!snapshot.success) throw new ConnectorInputError('宇彤云返回的工具列表无效，请联系平台管理员。')
  return snapshot.data
}
