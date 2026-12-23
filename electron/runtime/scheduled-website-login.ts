import { browserWorkspaceDisplayUrl, browserWorkspaceUrl } from '../../src/shared/browser-workspace'
import { sameLoginSite } from '../common/browser-workspace-navigation'
import { isScheduledWebsiteSource } from '../../src/shared/browser-navigation'
import type { BrowserWorkspaceAgent } from '../domain/browser-workspace'
import type { ScheduleApprovalDecision } from './conversation-schedule'

export function requiresWebsiteLogin(text: string): boolean {
  return /(?:店铺|卖家|商家|商户|管理|运营|企业|电商|门店|网站|平台|财务|订单)(?:管理)?后台|(?:商家|卖家|商户|店铺|对账)中心|(?:进入|访问|打开|登录).{0,30}(?:后台|控制台|管理端)|(?:网页登录|登录网站|登录网页|登录后访问)|(?:seller|merchant|admin) (?:portal|dashboard|console)/iu.test(text)
}

export async function prepareScheduledWebsite(
  browser: BrowserWorkspaceAgent, sources: readonly string[], request: (source?: string) => Promise<{ approved: boolean; reason: string }>, signal: AbortSignal,
): Promise<ScheduleApprovalDecision> {
  try {
    return await verifyLogin(browser, sources, request, signal)
  } catch {
    signal.throwIfAborted()
    return { loginError: '浏览器忙碌或页面已变化，请在网页稳定后重试。定时任务未启用。' }
  }
}

async function verifyLogin(
  browser: BrowserWorkspaceAgent, sources: readonly string[], request: (source?: string) => Promise<{ approved: boolean; reason: string }>, signal: AbortSignal,
): Promise<ScheduleApprovalDecision> {
  const current = browser.current()
  const source = sources.find(url => current && sameLoginSite(url, current.url)) ?? sources[0]
  if (source && browser.navigationError(source)) return { loginError: '该登录地址不受支持，请提供业务页面的公网 HTTPS 网址。' }
  if (!current || !browserWorkspaceUrl(current.url) || browser.navigationError(current.url) || (source && !sameLoginSite(source, current.url))) {
    browser.prepareLogin?.(source)
  }
  browser.reveal(true)
  try {
    const decision = await request(source)
    signal.throwIfAborted()
    if (!decision.approved) {
      if (decision.reason === 'timeout') return { loginError: '等待网站登录超时，定时任务未启用，请重新发起。', cancelled: true }
      if (['user_response', 'user_denied', 'dismissed'].includes(decision.reason)) return { loginError: '已取消网站登录，定时任务未启用。', cancelled: true }
      return { loginError: '网站登录已中断，定时任务未启用。' }
    }
  } finally { browser.finishHandoff() }
  const operation = await browser.beginOperation(signal)
  try {
    const page = browser.current()
    const tab = browser.state().tabs.find(item => item.id === page?.id)
    if (tab?.loading) return { loginError: '网页仍在加载，请等待业务页面加载完成后重试。' }
    if (!page || !tab || tab.error || page.status && page.status >= 400) return { loginError: '无法访问业务页面，请检查网址和登录状态后重试。' }
    const address = browserWorkspaceDisplayUrl(page.url)
    if (!address || browser.navigationError(address) || (address.startsWith('https:') && !isScheduledWebsiteSource(address))) {
      return { loginError: '请打开公网 HTTPS 业务页面，不能使用退出登录的网址。' }
    }
    if (sources.length && !sources.some(url => sameLoginSite(url, address))) return { loginError: '当前页面与指定网站不匹配，请提供登录后的业务网址。' }
    const revision = page.revision
    if (await page.inspect({ action: 'authentication' }) !== false) return { loginError: '网站仍要求登录或验证，请完成后重试。' }
    if (browser.current()?.id !== page.id || page.revision !== revision || operation.signal.aborted) {
      return { loginError: '登录页面已变化，请重新核对当前业务页面。' }
    }
    return { verifiedWebsite: address }
  } finally { operation.finish() }
}
