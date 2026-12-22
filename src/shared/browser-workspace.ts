import { z } from 'zod'

const id = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/)
const url = z.string().trim().min(1).max(4096)
const tabId = z.number().int().positive()
export const scheduleLoginPrefix = 'schedule-login-'
export const runLoginPrefix = 'run-login-'
export const draftBrowserPrefix = 'chat-draft-'

export const browserWorkspaceCommand = z.object({
  taskId: id,
  command: z.discriminatedUnion('action', [
    z.object({ action: z.literal('state') }).strict(),
    z.object({ action: z.literal('cancelRunLogin') }).strict(),
    z.object({ action: z.literal('confirmHandoff') }).strict(),
    z.object({ action: z.literal('openLogin'), url }).strict(),
    z.object({ action: z.literal('releaseLogin') }).strict(),
    z.object({ action: z.literal('attach'), token: z.string().uuid() }).strict(),
    z.object({ action: z.literal('new') }).strict(),
    z.object({ action: z.literal('pause') }).strict(),
    z.object({ action: z.literal('resume') }).strict(),
    z.object({ action: z.literal('select'), tabId }).strict(),
    z.object({ action: z.literal('close'), tabId }).strict(),
    z.object({ action: z.literal('navigate'), tabId: tabId.nullable(), url }).strict(),
    z.object({ action: z.literal('continueLogin'), tabId, origin: url }).strict(),
    z.object({ action: z.literal('zoom'), tabId, percent: z.number().int().min(50).max(150) }).strict(),
    z.object({ action: z.enum(['back', 'forward', 'reload', 'stop']), tabId }).strict(),
  ]),
}).strict()

export const browserWorkspaceViewport = z.object({
  taskId: id,
  token: z.string().uuid(),
  bounds: z.object({
    x: z.number().int().min(0).max(32768), y: z.number().int().min(0).max(32768),
    width: z.number().int().min(1).max(32768), height: z.number().int().min(1).max(32768),
  }).strict().nullable(),
  release: z.literal(true).optional(),
}).strict().refine(input => !input.release || input.bounds === null)

export type BrowserWorkspaceCommand = z.infer<typeof browserWorkspaceCommand>
export type BrowserWorkspaceHostCommand = {
  taskId: string
  command: Exclude<BrowserWorkspaceCommand['command'], { action: 'attach' }>
}
export type BrowserWorkspaceViewport = z.infer<typeof browserWorkspaceViewport>

export const browserWorkspaceState = z.object({
  revision: z.number().int().nonnegative(),
  activeId: tabId.nullable(),
  reveal: z.number().int(),
  handoff: z.boolean(),
  handoffCanConfirm: z.boolean().optional(),
  paused: z.boolean().optional(),
  aiRunning: z.boolean().optional(),
  operating: z.boolean().optional(),
  controlRevision: z.number().int().nonnegative().optional(),
  tabs: z.array(z.object({
    id: tabId,
    title: z.string().max(240),
    url: z.string().max(4096).refine(value => value === '' || !!browserWorkspaceUrl(value)),
    loading: z.boolean(),
    error: z.string().max(240).nullable(),
    notice: z.string().max(240).optional(),
    loginOrigin: z.string().refine(value => browserWorkspaceUrl(value)?.origin === value).optional(),
    canGoBack: z.boolean(),
    canGoForward: z.boolean(),
    zoomPercent: z.number().int().min(25).max(500),
  })).max(12),
})

export type BrowserWorkspaceState = z.infer<typeof browserWorkspaceState>

export function browserWorkspaceUrl(input: string): URL | undefined {
  if (input.length > 4096 || /[\\\s\p{Cc}]/u.test(input) || !/^https?:\/\//i.test(input)) return undefined
  try {
    const url = new URL(input)
    if (!url.username && !url.password && ['http:', 'https:'].includes(url.protocol)) return url
  } catch { /* Invalid address. */ }
}

const credentialKey = /^(?:code|state|nonce|token|(?:access|refresh|id|session|oauth)token|password|secret|clientsecret|apikey|authorization|proxyauthorization|cookie|setcookie|credential|signature|sig|session(?:id|key)?|ticket|jwt|assertion|samlresponse|codeverifier|keypairid|ossaccesskeyid|awsaccesskeyid|x(?:amz|goog|oss)(?:signature|credential|securitytoken))$/i
const jwt = /^eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/

function displayUrl(raw: string, depth: number): string {
  const address = browserWorkspaceUrl(raw)
  if (!address) return ''
  const params = new URLSearchParams()
  for (const [key, value] of address.searchParams) {
    if (credentialKey.test(key.replace(/[-_]/g, '')) || jwt.test(value)) continue
    if (/^https?:\/\//i.test(value)) {
      const nested = depth < 2 ? displayUrl(value, depth + 1) : ''
      if (nested) params.append(key, nested)
    } else {
      params.append(key, value)
    }
  }
  // Keep ordinary SPA routes while omitting fragments used for credentials or callbacks.
  if (!/^#\/[\p{L}\p{N}_/-]{0,240}$/u.test(address.hash) ||
    /(?:^|\/)(?:oauth|callback|token|session|signature|reset|verify)(?:\/|$)/i.test(address.hash) ||
    address.hash.split('/').some(part => /^[a-z0-9_-]{32,}$/i.test(part))) address.hash = ''
  if (params.toString() !== address.searchParams.toString()) address.search = params.toString()
  return address.href.length <= 4096 ? address.href : address.origin
}

export function browserWorkspaceDisplayUrl(raw: string): string {
  return displayUrl(raw, 0)
}

// A Chinese instruction can immediately follow an unquoted URL. Do not split on Han characters in general.
const instructionTail = /(?:中|里|上)(?:拉取|抓取|获取|查询|读取|提取|采集|下载|导出|查看|搜索)[\p{Script=Han}\d]{1,64}$/u

export function reconcileWebsiteSource(source: string, targets: readonly string[]): string {
  if (targets.includes(source)) return source
  const url = browserWorkspaceUrl(source)
  if (!url || url.search || url.hash) return source
  for (const target of targets) {
    const candidate = browserWorkspaceUrl(target)
    if (!candidate || candidate.origin !== url.origin || candidate.search || candidate.hash ||
      !url.pathname.startsWith(candidate.pathname) || candidate.pathname.endsWith('/')) continue
    try {
      const suffix = decodeURIComponent(url.pathname.slice(candidate.pathname.length))
      if (suffix.search(instructionTail) === 0) return target
    } catch { /* Keep malformed percent escapes unchanged. */ }
  }
  return source
}

export function browserWorkspaceSourceUrls(text: string): string[] {
  const urls = [...text.matchAll(/https:\/\/[^\s<>"'`，。；、！？（）【】《》“”‘’]+/gi)].flatMap(entry => {
    const [match] = entry
    let raw = match.replace(/[),.;!?\]}]+$/, '')
    const offset = raw.search(instructionTail)
    const before = text[entry.index - 1] ?? ''
    if (offset > 0 && !/[?#]/.test(raw) && /\/[a-z0-9._~-]+$/i.test(raw.slice('https://'.length, offset)) &&
        !/["'\x60<（【《(“‘]/u.test(before)) raw = raw.slice(0, offset)
    const url = browserWorkspaceUrl(raw)
    return url?.protocol === 'https:' ? [browserWorkspaceDisplayUrl(raw)].filter(Boolean) : []
  })
  return [...new Set(urls)].slice(0, 8)
}
