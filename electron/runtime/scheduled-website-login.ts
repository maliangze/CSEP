import { browserWorkspaceDisplayUrl, browserWorkspaceUrl } from '../../src/shared/browser-workspace'
import { browserWorkspaceAllowsRedirect } from '../common/browser-workspace-navigation'
import type { BrowserWorkspaceAgent } from '../domain/browser-workspace'
import type { ScheduleApprovalDecision } from './conversation-schedule'

export function requiresWebsiteLogin(text: string): boolean {
  return /(?:店铺|卖家|商家|商户|管理|运营|企业|电商|门店|网站|平台|财务|订单)(?:管理)?后台|(?:商家|卖家|商户|店铺|对账)中心|(?:进入|访问|打开|登录).{0,30}(?:后台|控制台|管理端)|(?:网页登录|登录网站|登录网页|登录后访问)|(?:seller|merchant|admin) (?:portal|dashboard|console)/iu.test(text)
}

export async function prepareScheduledWebsite(
  browser: BrowserWorkspaceAgent, sources: readonly string[], request: () => Promise<boolean>, signal: AbortSignal,
): Promise<ScheduleApprovalDecision> {
  const current = browser.current()
  const source = sources[0]
  if (source && browser.navigationError(source)) return false
  if (!current || !browserWorkspaceUrl(current.url) || source && !browserWorkspaceAllowsRedirect(source, current.url)) {
    browser.prepareLogin?.(source)
  }
  browser.reveal(true)
  try {
    if (!await request()) return false
    signal.throwIfAborted()
  } finally { browser.finishHandoff() }
  const operation = await browser.beginOperation(signal)
  try {
    const page = browser.current()
    const tab = browser.state().tabs.find(item => item.id === page?.id)
    if (!page || !tab || tab.loading || tab.error || page.status && page.status >= 400) return false
    const address = browserWorkspaceDisplayUrl(page.url)
    if (!address || browser.navigationError(address) ||
      source && !browserWorkspaceAllowsRedirect(source, address)) return false
    const revision = page.revision
    if (await page.inspect({ action: 'authentication' }) !== false || browser.current()?.id !== page.id ||
      page.revision !== revision || operation.signal.aborted) return false
    return { verifiedWebsite: source ?? address }
  } finally { operation.finish() }
}
