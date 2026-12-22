import type { App } from 'electron'
import { parseSkillImportLink, skillImportScheme } from '../common/skill-import-link'
import { logger } from '../common/logger'
import { recordWechatShare } from '../common/wechat-share-log'
import { parseMacWechatShareUrl } from '../runtime/mac-wechat-share'
import { parseWindowsWechatShareArg } from '../runtime/windows-wechat-share'

export type SkillImportLink = { instanceId: string; sessionId: string }

/** Register synchronously, before whenReady, so macOS cold-start URLs cannot be lost. */
export function installSkillImportDeepLinks(application: Pick<App, 'on' | 'removeListener' | 'requestSingleInstanceLock' | 'quit'>,
  options: { argv: readonly string[]; trustedInstances: ReadonlySet<string>; focus(): void; windowsShare?: boolean; macShare?: boolean; acceptLinks?: boolean }) {
  const acceptLinks = options.acceptLinks !== false
  const queue: SkillImportLink[] = []
  let consume: ((link: SkillImportLink) => Promise<void>) | undefined
  let draining = false
  let disposed = false
  let onShare: ((id: string, cold: boolean) => void) | undefined
  let earlyShare: { id: string; cold: boolean; at: number } | undefined
  let onMacShare: ((id: string, cold: boolean) => void) | undefined
  let earlyMacShare: { id: string; cold: boolean; at: number } | undefined
  const dispatchWindowsShare = (id: string, cold: boolean) => {
    recordWechatShare(cold ? 'activation_cold' : 'activation_running')
    onShare?.(id, cold)
  }
  const shareFrom = (argv: readonly string[], cold: boolean) => {
    if (!acceptLinks || !options.windowsShare || disposed) return false
    const ids = argv.map(parseWindowsWechatShareArg).filter((id): id is string => id !== undefined)
    if (ids.length !== 1) {
      if (ids.length > 1) recordWechatShare('activation_ambiguous')
      return false
    }
    if (onShare) dispatchWindowsShare(ids[0], cold)
    else earlyShare ??= { id: ids[0], cold, at: Date.now() }
    return true
  }
  const macShareFromUrl = (raw: string, cold: boolean) => {
    const id = acceptLinks && options.macShare ? parseMacWechatShareUrl(raw) : undefined
    if (!id || disposed) return false
    if (onMacShare) onMacShare(id, cold)
    else earlyMacShare ??= { id, cold, at: Date.now() }
    return true
  }
  const log = logger.child('skill-import-link')
  const drain = async () => {
    if (draining || !consume || disposed) return
    draining = true
    try {
      while (queue.length && !disposed) {
        const item = queue.shift()!
        try { await consume(item) } catch { log.warn('import activation failed') }
      }
    } finally { draining = false }
  }
  const enqueue = (raw: string) => {
    if (!acceptLinks) return
    const link = parseSkillImportLink(raw, options.trustedInstances)
    if (!link || disposed) return
    if (queue.some(item => item.instanceId === link.instanceId && item.sessionId === link.sessionId)) return
    if (queue.length >= 16) { log.warn('import activation queue full'); return }
    queue.push(link)
    void drain()
  }
  const onUrl = (event: { preventDefault(): void }, url: string) => {
    event.preventDefault()
    if (!macShareFromUrl(url, !onMacShare)) enqueue(url)
  }
  const onSecondInstance = (_event: unknown, argv: string[]) => {
    const links = argv.filter(arg => arg.startsWith(skillImportScheme))
    if (!shareFrom(argv, false) && !links.length) options.focus()
    for (const arg of links) enqueue(arg)
  }
  if (acceptLinks) application.on('open-url', onUrl)
  const primary = application.requestSingleInstanceLock()
  if (!primary) {
    application.removeListener('open-url', onUrl)
    application.quit()
  } else {
    application.on('second-instance', onSecondInstance)
    shareFrom(options.argv, true)
    for (const arg of options.argv) if (arg.startsWith(skillImportScheme)) enqueue(arg)
  }
  return {
    primary,
    attachWindowsShare(handler: (id: string, cold: boolean) => void): void {
      onShare = handler
      const item = earlyShare
      earlyShare = undefined
      if (!disposed && item) {
        if (Date.now() - item.at < 25_000) dispatchWindowsShare(item.id, item.cold)
        else recordWechatShare('activation_expired')
      }
    },
    attachMacShare(handler: (id: string, cold: boolean) => void): void {
      onMacShare = handler
      const item = earlyMacShare
      earlyMacShare = undefined
      if (!disposed && item && Date.now() - item.at < 25_000) handler(item.id, item.cold)
    },
    hasPendingLinks(): boolean { return queue.length > 0 },
    attach(handler: (link: SkillImportLink) => Promise<void>): void { consume = handler; void drain() },
    dispose(): void {
      disposed = true
      earlyShare = undefined
      earlyMacShare = undefined
      onShare = undefined
      onMacShare = undefined
      queue.length = 0
      application.removeListener('open-url', onUrl)
      application.removeListener('second-instance', onSecondInstance)
    },
  }
}
