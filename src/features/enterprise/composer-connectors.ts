import { connectorNames as composerConnectorNames, type ConnectorId } from '../../shared/connectors'

export { composerConnectorNames }

export function withComposerConnector(text: string, connectorId?: ConnectorId): string {
  const prompt = text.trim()
  return prompt && connectorId ? `请使用${composerConnectorNames[connectorId]}连接器完成以下需求：\n\n${prompt}` : prompt
}
