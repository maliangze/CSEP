import { getDomain } from 'tldts'
import { browserWorkspaceUrl } from '../../src/shared/browser-workspace'

/** Approval covers HTTPS redirects within the same registrable domain. */
export function browserWorkspaceAllowsRedirect(from: string, to: string): boolean {
  const source = browserWorkspaceUrl(from)
  const destination = browserWorkspaceUrl(to)
  if (!source || !destination) return false
  return source.origin === destination.origin || sameLoginSite(from, to)
}

/** Private hosting suffixes keep independent tenants separate. */
export function sameLoginSite(from: string, to: string): boolean {
  const source = browserWorkspaceUrl(from)
  const target = browserWorkspaceUrl(to)
  if (source?.protocol !== 'https:' || target?.protocol !== 'https:' || source.port !== target.port) return false
  const domain = getDomain(source.hostname, { allowPrivateDomains: true })
  return source.origin === target.origin || !!domain && domain === getDomain(target.hostname, { allowPrivateDomains: true })
}

export function browserWorkspaceLoadError(code: number): string {
  if (code === -105 || code === -137) return '域名解析失败，请检查网址或 DNS 设置。'
  if (code <= -200 && code >= -299) return '网页证书验证失败，请检查证书和系统时间。'
  if (code === -7 || code === -118) return '网页连接超时，请稍后重试。'
  if (code === -20 || code === -22) return '网页请求被安全策略拦截，请检查网址是否为公网 HTTPS。'
  if (code === -106) return '网络已断开，请检查网络连接。'
  if (code === -102) return '网站拒绝连接，请检查网址和端口。'
  return `网页加载失败（错误码 ${code}），请检查网络或重试。`
}
