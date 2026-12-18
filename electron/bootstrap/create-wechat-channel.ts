import { basename } from 'node:path'
import { WECHAT_MEDIA_MAX_BYTES, type WechatMediaKind } from '../../src/shared/wechat-connector'
import type { WechatInboxStore } from '../data/wechat-inbox-store'
import { readWechatLocalFile, saveWechatLocalFile, type WechatMediaStore } from '../data/wechat-media-store'
import { AppError } from '../errors/app-error'
import { WechatIlink, type WechatIlinkBinding } from '../runtime/wechat-ilink'
import { inspectWechatMedia, WechatMediaError } from '../runtime/wechat-ilink-media'
import { WechatChannel, type WechatChannelStatus } from '../service/wechat-channel'
import { openWechatConversation, openSharedWechatConversation } from '../service/wechat-conversation'
import { WechatInboxService } from '../service/wechat-inbox-service'

type Options = Parameters<typeof openWechatConversation>[0] & {
  credentials: WechatIlinkBinding
  journal: Pick<WechatInboxStore, 'read' | 'write'>
  media: Pick<WechatMediaStore, 'list' | 'read' | 'put'>
  fetch?: typeof fetch
  onStatus?: (status: WechatChannelStatus) => void
  shared?: Parameters<typeof openSharedWechatConversation>[0]['shared']
}

/** Main-process assembly for a verified binding. The caller decides when to start and owns auth lifecycle. */
export async function createWechatChannel(options: Options) {
  const { media, owner, taskId } = options
  const controller = new AbortController()
  const assertCurrent = () => {
    if (controller.signal.aborted || !options.isCurrent()) throw new AppError('INVALID_STATE')
  }
  const transport = new WechatIlink(options.credentials, options.fetch)
  const conversation = options.shared ? { ...openSharedWechatConversation({ ...options, shared: options.shared }), whenIdle: undefined }
    : await openWechatConversation({ ...options, approve: (runId, summary, signal) => inbox.approveRun(runId, summary, signal) })
  const inbox: WechatInboxService = new WechatInboxService({ scope: options.scope, owner: options.owner, bindingId: options.bindingId, taskId: options.taskId,
    isBindingCurrent: options.isCurrent, sharedConversation: !!options.shared,
    workspaceRevision: () => options.shared?.revision ?? options.workspace?.()?.revision, journal: options.journal, transport, conversation, media })
  return {
    channel: new WechatChannel({ inbox, stopConversation: () => { controller.abort(); return conversation.stop() }, onStatus: options.onStatus }),
    settled: conversation.settled,
    whenIdle: conversation.whenIdle,
    approve: (runId: string, summary: string, signal: AbortSignal) => inbox.approveRun(runId, summary, signal),
    sendConversationMedia: inbox.sendMedia.bind(inbox),
    sendText: inbox.sendText.bind(inbox),
    async image(runId: string, signal: AbortSignal) {
      assertCurrent()
      const stored = await media.read(owner, taskId, runId, signal)
      assertCurrent()
      return stored?.info.kind === 'image' ? { data: stored.bytes.toString('base64'), mimeType: stored.info.mimeType } : undefined
    },
    media: {
      async list() {
        assertCurrent()
        const result = await media.list(owner, taskId)
        assertCurrent()
        return result
      },
      async save(id: string, destination: string) {
        assertCurrent()
        const record = await media.read(owner, taskId, id, controller.signal)
        assertCurrent()
        if (!record) throw new AppError('NOT_FOUND')
        await saveWechatLocalFile(destination, record.bytes, controller.signal)
      },
      send(kind: WechatMediaKind, path: string) {
        assertCurrent()
        return inbox.sendMedia(async signal => {
          const bytes = await readWechatLocalFile(path, WECHAT_MEDIA_MAX_BYTES[kind], signal)
          assertCurrent()
          try { return inspectWechatMedia(kind, bytes, basename(path)) }
          catch (error) {
            if (error instanceof WechatMediaError) throw new AppError('INVALID_ARGUMENT', { message: '文件格式不受支持。' })
            throw error
          }
        })
      },
    },
  }
}
