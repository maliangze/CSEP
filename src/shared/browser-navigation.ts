import { z } from 'zod'

const navigationInput = z.object({ url: z.string().max(4096) }).strict()
const actionRoute = /(?:^|[^a-z])(?:logout|log[-_]?out|sign[-_]?out|delete|remove|destroy|revoke|unsubscribe|submit|confirm|approve|reject|authorize|pay|checkout|purchase|download|export)(?:[^a-z]|$)/i
const redirectParameter = /^(?:redirect(?:_?uri|_?url|_?to)?|returnto|return_?url|next|callback|continue|url|target)$/i

export function isOrdinaryBrowserOrigin(url: URL): boolean {
  const host = url.hostname.replace(/\.$/, '')
  return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password && !url.port && host.includes('.') &&
    !/^(?:\d+\.){3}\d+$/.test(host) && !/\.(?:localhost|local|internal|lan|home|corp)$/i.test(host)
}

export function classifyBrowserNavigation(input: unknown): 'routine' | 'redirect-unverified' | 'restricted' {
  const parsed = navigationInput.safeParse(input)
  if (!parsed.success || !/^https?:\/\//i.test(parsed.data.url) || /[\\\s\p{Cc}]/u.test(parsed.data.url)) return 'restricted'
  try {
    const url = new URL(parsed.data.url)
    if (!isOrdinaryBrowserOrigin(url)) return 'restricted'
    const route = decodeURIComponent(`${url.pathname}${url.hash}`)
    if (actionRoute.test(route) || /(?:^|\/)oauth2?\//i.test(route)) return 'restricted'
    let redirect = false
    for (const [key, value] of url.searchParams) {
      if (actionRoute.test(key) || /^(?:action|op|operation|method|cmd|do)$/i.test(key) && actionRoute.test(value)) return 'restricted'
      if (redirectParameter.test(key)) redirect = true
    }
    return redirect ? 'redirect-unverified' : 'routine'
  } catch { return 'restricted' }
}

export function isWebsiteLoginUrl(url: URL): boolean {
  return /^(?:login|sign-?in|passport|sso|auth|accounts?)\./i.test(url.hostname) ||
    /(?:^|[/#])(?:login|sign-?in|sso|oauth2?|authenticate|passport)(?:[/.?#]|$)/i.test(url.pathname + url.hash)
}

export function isScheduledWebsiteSource(url: string): boolean {
  try {
    const parsed = new URL(url)
    const logout = /(?:^|[^a-z])(?:log[-_]?out|sign[-_]?out)(?:[^a-z]|$)/i
    return isOrdinaryBrowserOrigin(parsed) && parsed.protocol === 'https:' &&
      !logout.test(decodeURIComponent(parsed.pathname + parsed.hash)) &&
      ![...parsed.searchParams].some(([key, value]) => logout.test(key) || /^(?:action|op|operation|method|cmd|do)$/i.test(key) && logout.test(value))
  } catch { return false }
}
