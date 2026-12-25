import { createHash } from 'node:crypto'
import type { ConnectorId } from '../../src/shared/connectors'

export function scheduledMcpServerName(connectorId: ConnectorId, serverName: string): string {
  const digest = createHash('sha256').update(`${connectorId}:${serverName}`).digest('hex').slice(0, 18)
  return `c${digest}`
}

export function mcpToolName(serverName: string, originalName: string): string {
  const prefix = `mcp__${serverName}__`
  const available = 64 - prefix.length
  if (/^[a-zA-Z0-9_-]+$/.test(originalName) && originalName.length <= available) return prefix + originalName
  const hash = createHash('sha256').update(originalName).digest('hex').slice(0, 10)
  return prefix + originalName.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, available - hash.length - 1) + '_' + hash
}
