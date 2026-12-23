import type { PiMessage } from './pi-coding-agent-adapter'

export function claudeGatewayBaseUrl(gatewayUrl: string): string {
  const url = new URL(gatewayUrl)
  const path = url.pathname.replace(/\/+$/, '')
  if (!path.endsWith('/v1') || url.search || url.hash || url.username || url.password) {
    throw new Error('Claude Messages requires a SEP gateway URL ending in /v1.')
  }
  url.pathname = path.slice(0, -3)
  return url.href.replace(/\/$/, '')
}

/** Replay foreign calls with unique, valid IDs on a request copy, keeping native Claude history intact. */
export function prepareMessagesHistory(messages: readonly PiMessage[], model: { id: string; provider: string }): PiMessage[] {
  const usedIds = new Set<string>()
  for (const message of messages) {
    if (message.role === 'assistant') for (const part of message.content) {
      if (part.type === 'toolCall') usedIds.add(part.id)
    }
  }
  const mappedIds = new Map<string, string>()
  let nextId = 0
  return messages.map(message => {
    if (message.role === 'toolResult') {
      const id = mappedIds.get(message.toolCallId)
      return id ? { ...message, toolCallId: id } : message
    }
    if (message.role !== 'assistant') return message
    const native = message.api === 'anthropic-messages' && message.provider === model.provider && message.model === model.id
    if (native) {
      for (const part of message.content) if (part.type === 'toolCall') mappedIds.delete(part.id)
      return message
    }
    return { ...message, content: message.content.filter(part => part.type !== 'thinking').map(part => {
      if (part.type !== 'toolCall') return part
      // Pi truncates foreign IDs to 64 characters. Their prefixes can collide.
      let id: string
      do { id = `csep_history_${++nextId}` } while (usedIds.has(id))
      usedIds.add(id)
      mappedIds.set(part.id, id)
      return { ...part, id }
    }) }
  })
}
