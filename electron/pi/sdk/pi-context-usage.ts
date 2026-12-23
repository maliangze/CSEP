import type { PiContextSdk } from './pi-coding-agent-adapter'
import type { ContextUsage } from '../../../src/shared/context-usage'

export const GATEWAY_CONTEXT_WINDOW = 128_000

export function estimateRequestOverhead(payload: unknown): Pick<NonNullable<ContextUsage['breakdown']>, 'system' | 'tools'> | undefined {
  if (!payload || typeof payload !== 'object') return
  const size = (value: unknown) => typeof value === 'string' ? value.length : JSON.stringify(value ?? '').length
  let system: number
  if ('input' in payload && Array.isArray(payload.input)) {
    system = payload.input.filter(message => message?.role === 'system' || message?.role === 'developer')
      .reduce<number>((sum, message) => sum + size(message.content), 0)
  } else if ('messages' in payload && Array.isArray(payload.messages)) {
    const topSystem = 'system' in payload && payload.system != null ? size(payload.system) : 0
    const roleSystem = payload.messages
      .filter(message => message?.role === 'system' || message?.role === 'developer')
      .reduce<number>((sum, message) => sum + size(message.content), 0)
    system = topSystem + roleSystem
  } else return
  const tools = 'tools' in payload && Array.isArray(payload.tools) && payload.tools.length ? JSON.stringify(payload.tools).length : 0
  return { system: Math.ceil(system / 4), tools: Math.ceil(tools / 4) }
}

/** Match the SDK estimate without opening a writable session or starting tools. */
export function sessionContextUsage(sdk: PiContextSdk, content: string, sessionId: string): ContextUsage | null {
  const { buildContextEntries, buildSessionContext, calculateContextTokens, estimateTokens, migrateSessionEntries, parseSessionEntries } = sdk
  const fileEntries = parseSessionEntries(content)
  if (fileEntries[0]?.type !== 'session' || fileEntries[0].id !== sessionId) return null
  migrateSessionEntries(fileEntries)
  const entries = fileEntries.filter(entry => entry.type !== 'session')
  const messages = buildSessionContext(entries).messages
  let trailingTokens = 0
  // Kept messages precede the compaction marker in storage but follow its summary in context.
  // Their old usage must not be used until a later response supplies fresh accounting.
  const contextEntries = buildContextEntries(entries)
  const activeIds = new Set(contextEntries.map(entry => entry.id))
  const compaction = contextEntries.find(entry => entry.type === 'compaction')
  const compactionIndex = compaction ? entries.indexOf(compaction) : -1
  const hasFreshUsage = entries.slice(compactionIndex + 1).some(entry => activeIds.has(entry.id) && entry.type === 'message' &&
    entry.message.role === 'assistant' && entry.message.stopReason !== 'aborted' && entry.message.stopReason !== 'error' &&
    calculateContextTokens(entry.message.usage) > 0)
  if (compaction && !hasFreshUsage) return { tokens: null, contextWindow: GATEWAY_CONTEXT_WINDOW, percent: null }
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]
    if (message.role === 'assistant' && message.stopReason !== 'aborted' && message.stopReason !== 'error') {
      const usage = calculateContextTokens(message.usage)
      if (usage > 0) return result(usage + trailingTokens)
    }
    trailingTokens += estimateTokens(message)
  }
  return result(trailingTokens)
}

function result(tokens: number): ContextUsage {
  return { tokens, contextWindow: GATEWAY_CONTEXT_WINDOW, percent: tokens / GATEWAY_CONTEXT_WINDOW * 100 }
}
