import { BlockList, isIP } from 'node:net'
import type { Session } from 'electron'
import { withTimeout } from '../common/with-timeout'

const localName = /(?:^|\.)(?:localhost|local|internal|lan|home|corp|onion|test|invalid|example)$/i
const domainName = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i
const nonPublicV4 = new BlockList()
for (const [prefix, bits] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12],
  ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15],
  ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 3],
] as const) nonPublicV4.addSubnet(prefix, bits)
const unicastV6 = new BlockList()
unicastV6.addSubnet('2000::', 3, 'ipv6')
const nonPublicV6 = new BlockList()
for (const [prefix, bits] of [
  ['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20],
] as const) nonPublicV6.addSubnet(prefix, bits, 'ipv6')

function publicAddress(address: string): boolean {
  const family = isIP(address)
  if (family === 4) return !nonPublicV4.check(address)
  return family === 6 && unicastV6.check(address, 'ipv6') && !nonPublicV6.check(address, 'ipv6')
}

function parseUrl(raw: string): URL | undefined {
  if (raw.length > 16_384) return
  try { return new URL(raw) } catch { return undefined }
}

function publicHost(url: URL): string | undefined {
  const hostname = url.hostname.replace(/\.$/, '')
  if (!url.username && !url.password && hostname.length <= 253 && !isIP(hostname) && domainName.test(hostname) && !localName.test(hostname)) {
    return hostname
  }
}

export function validateBrowserFixtureOrigin(value?: string): string | undefined {
  if (value === undefined) return
  const url = parseUrl(value)
  if (!url || url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !url.port || value !== url.origin) {
    throw new Error('Browser workspace test fixtures must use an exact loopback HTTP origin.')
  }
  return url.origin
}

export function browserWorkspaceAllowsPage(raw: string, fixture?: string): boolean {
  const url = parseUrl(raw)
  return !!url && !url.username && !url.password &&
    (url.origin === fixture || (url.protocol === 'https:' && publicHost(url) !== undefined))
}

export function browserWorkspaceAllowsFrame(raw: string, mainFrame: boolean, fixture?: string): boolean {
  if (raw === 'about:blank') return true
  if (!mainFrame && (raw === 'about:srcdoc' || raw.startsWith('data:') || raw.startsWith('blob:null/'))) return true
  if (!mainFrame && raw.startsWith('blob:')) return browserWorkspaceAllowsPage(raw.slice(5), fixture)
  return browserWorkspaceAllowsPage(raw, fixture)
}

export function installBrowserWorkspaceNetworkGuard(partition: Session, active: () => boolean, fixture?: string,
  report?: (id: number, message: string, jsonStatus?: number, url?: string) => void,
  allowsDocument?: (id: number, url: string, mainFrame: boolean) => boolean): void {
  const pending = new Map<string, Promise<string | undefined>>()
  const permittedDns = (hostname: string): Promise<string | undefined> => {
    const existing = pending.get(hostname)
    if (existing) return existing
    // Same Chromium resolver used by the embedded session. This is a preflight
    // check, not endpoint pinning or a replacement for a network egress policy.
    if (pending.size >= 64) return Promise.resolve('域名检查繁忙，请稍后重试。')
    const lookup = withTimeout(Promise.resolve().then(() => partition.resolveHost(hostname)), 5_000, 'Browser workspace DNS preflight')
      .then(({ endpoints }) => endpoints.length === 0 ? '域名解析失败，未取得可用的网络地址。'
        : endpoints.every(endpoint => publicAddress(endpoint.address)) ? undefined : '网络策略已拦截此网页，域名解析结果包含内网或保留地址。')
      .catch(() => '域名解析失败或超时，请检查 DNS 设置后重试。')
      .finally(() => { pending.delete(hostname) })
    pending.set(hostname, lookup)
    return lookup
  }

  // Use one handler for the dedicated partition. This covers browser-started
  // requests as well as agent navigation, including redirects and worker requests.
  partition.webRequest.onBeforeRequest(({ url: raw, resourceType, webContentsId }, callback) => {
    const deny = (message = '网页请求已拦截。浏览器工作区只允许访问公网 HTTPS 地址。') => {
      if (resourceType === 'mainFrame' && webContentsId !== undefined) {
        report?.(webContentsId, message)
      }
      callback({ cancel: true })
    }
    if (!active()) { callback({ cancel: true }); return }
    const mainFrame = resourceType === 'mainFrame'
    if ((mainFrame || resourceType === 'subFrame') && webContentsId !== undefined &&
      allowsDocument?.(webContentsId, raw, mainFrame) === false) { deny('此站点超出了定时任务保存的网页来源。'); return }
    const url = parseUrl(raw)
    if (!url) { callback({ cancel: true }); return }
    const fixtureRequest = url.origin === fixture && !url.username && !url.password
    if (fixtureRequest || (url.protocol !== 'https:' && url.protocol !== 'wss:' &&
      browserWorkspaceAllowsFrame(raw, mainFrame, fixture))) {
      callback({})
      return
    }
    const hostname = (url.protocol === 'https:' || (url.protocol === 'wss:' && !mainFrame)) ? publicHost(url) : undefined
    if (!hostname) { deny(); return }
    void permittedDns(hostname).then(reason => {
      if (reason) deny(reason)
      else callback({ cancel: !active() })
    })
  })
  partition.webRequest.onHeadersReceived((details, callback) => {
    if (details.resourceType !== 'mainFrame' || [301, 302, 303, 307, 308].includes(details.statusCode)) {
      callback({})
      return
    }
    const json = Object.entries(details.responseHeaders ?? {}).some(([key, values]) =>
      key.toLowerCase() === 'content-type' && values.some(value =>
        /^(?:application\/(?:json|[^;\s]+\+json|x-ndjson)|text\/json)$/i.test(value.split(';')[0].trim())))
    if (json && details.webContentsId !== undefined) report?.(details.webContentsId, '此地址返回原始数据，请使用网页界面。', details.statusCode, details.url)
    callback({ cancel: json })
  })
}
