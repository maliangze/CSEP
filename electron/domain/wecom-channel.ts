import type { WecomChannelAction, WecomChannelState } from '../../src/shared/wecom-channel'
import type { TaskOwnerScope } from '../data/scope-path'

export interface WecomChannelBinding {
  revision: string
  botId: string
  botSecret?: string
  receiveEnabled?: boolean
  sendFrozen?: boolean
}
export interface WecomChannelPort {
  state(scope: TaskOwnerScope): WecomChannelState | undefined
  start(scope: TaskOwnerScope, binding: WecomChannelBinding): void
  stop(scope?: TaskOwnerScope): void
  verify(binding: WecomChannelBinding, signal: AbortSignal): Promise<void>
  configure(scope: TaskOwnerScope, binding: WecomChannelBinding, input: WecomChannelAction): Promise<void>
}
export interface WecomMedia {
  kind: 'image' | 'file' | 'video'
  url: string
  key?: string
}
export interface WecomIncoming {
  id: string
  sender: string
  chatId?: string
  text: string
  media: WecomMedia[]
  reply(streamId: string, text: string, finish: boolean): Promise<void>
}
export interface WecomTransport {
  stop(): void
  send(to: string, text: string): Promise<void>
  sendFile(to: string, name: string, bytes: Buffer, signal: AbortSignal): Promise<void>
  download(item: WecomMedia, signal: AbortSignal): Promise<{ bytes: Uint8Array; name: string }>
}
export type OpenWecomTransport = (credentials: { botId: string; secret: string }, callbacks: {
  status(value: WecomChannelState['status']): void
  message(message: WecomIncoming): void
}) => WecomTransport
