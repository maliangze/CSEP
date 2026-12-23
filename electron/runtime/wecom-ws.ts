import { WSClient, WSAuthFailureError, WSReconnectExhaustedError, decryptFile } from '@wecom/aibot-node-sdk'
import { z } from 'zod'
import type { OpenWecomTransport, WecomMedia } from '../domain/wecom-channel'

const remoteId = z.string().min(1).max(256).regex(/^[^\s\p{Cc}]+$/u)
const media = z.object({ url: z.string().max(8192), aeskey: z.string().max(128).optional() })
const text = z.object({ content: z.string().max(32000) })
const message = z.object({
  headers: z.object({ req_id: remoteId }),
  body: z.object({
    msgid: remoteId, aibotid: remoteId, chattype: z.enum(['single', 'group']), chatid: remoteId.optional(),
    from: z.object({ userid: remoteId }), msgtype: z.enum(['text', 'image', 'file', 'video', 'voice', 'mixed']),
    text: text.optional(), voice: text.optional(), image: media.optional(), file: media.optional(), video: media.optional(),
    mixed: z.object({ msg_item: z.array(z.object({ msgtype: z.enum(['text', 'image']), text: text.optional(), image: media.optional() })).max(10) }).optional(),
  }),
})

export function parseWecomMessage(frame: unknown, botId: string) {
  const parsed = message.safeParse(frame)
  if (!parsed.success || parsed.data.body.aibotid !== botId) return undefined
  const { headers, body } = parsed.data
  if (body.chattype === 'group' && !body.chatid) return undefined
  const mediaItems: WecomMedia[] = []
  const add = (kind: WecomMedia['kind'], item?: z.infer<typeof media>) => {
    if (item) mediaItems.push({ kind, url: item.url, key: item.aeskey })
  }
  let prompt = ''
  switch (body.msgtype) {
    case 'text': prompt = body.text?.content ?? ''; break
    case 'voice': prompt = body.voice?.content ?? ''; break
    case 'image': add('image', body.image); break
    case 'file': add('file', body.file); break
    case 'video': add('video', body.video); break
    case 'mixed':
      for (const item of body.mixed?.msg_item ?? []) {
        if (item.msgtype === 'text') prompt += (item.text?.content ?? '') + '\n'
        else add('image', item.image)
      }
  }
  return { headers, id: body.msgid, sender: body.from.userid, chatId: body.chattype === 'group' ? body.chatid : undefined,
    text: prompt.trim().slice(0, 16000), media: mediaItems }
}

const noop = () => undefined
const maxMediaBytes = 20 * 1024 * 1024

export const openWecomTransport: OpenWecomTransport = (credentials, callbacks) => {
  const client = new WSClient({ ...credentials, maxAuthFailureAttempts: 1, maxReconnectAttempts: 8, maxReplyQueueSize: 4,
    wsOptions: { maxPayload: 1024 * 1024 }, logger: { debug: noop, info: noop, warn: noop, error: noop } })
  let online = false
  let stopped = false
  let displaced = false
  client.on('authenticated', () => { online = true; callbacks.status('online') })
  client.on('reconnecting', () => { if (!displaced) callbacks.status('retrying') })
  client.on('disconnected', () => {
    online = false
    if (!stopped && !displaced) callbacks.status('retrying')
  })
  client.on('event.disconnected_event', () => { displaced = true; online = false; callbacks.status('conflict') })
  client.on('error', error => {
    if (error instanceof WSAuthFailureError || error instanceof WSReconnectExhaustedError) callbacks.status('error')
  })
  const assertOnline = () => { if (stopped || !online) throw new Error('企业微信机器人未在线。') }
  client.on('message', frame => {
    if (!online || stopped) return
    const parsed = parseWecomMessage(frame, credentials.botId)
    if (!parsed) return
    const { headers, ...event } = parsed
    callbacks.message({ ...event, async reply(streamId, content, finish) {
      assertOnline()
      await client.replyStream({ headers }, streamId, content, finish)
    } })
  })
  client.connect()
  return {
    stop() { stopped = true; online = false; client.disconnect(); client.removeAllListeners() },
    async send(to, content) {
      assertOnline()
      await client.sendMessage(to, { msgtype: 'markdown', markdown: { content } })
    },
    async sendFile(to, name, bytes, signal) {
      signal.throwIfAborted()
      assertOnline()
      if (!bytes.length || bytes.length > maxMediaBytes) throw new Error('企业微信附件大小不符合要求。')
      const result = await client.uploadMedia(bytes, { type: 'file', filename: name })
      signal.throwIfAborted()
      assertOnline()
      if (!result.media_id) throw new Error('企业微信素材上传未确认。')
      await client.sendMessage(to, { msgtype: 'file', file: { media_id: result.media_id } })
    },
    async download(item, signal) {
      signal.throwIfAborted()
      const url = new URL(item.url)
      if (url.protocol !== 'https:' || url.port || url.username || url.password ||
          !(url.hostname === 'weixin.qq.com' || url.hostname.endsWith('.weixin.qq.com') || url.hostname === 'wework.qpic.cn')) {
        throw new Error('企业微信附件地址不受支持。')
      }
      // Keep HTTP redirects and maximum download size in the client boundary.
      const response = await fetch(url, { redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]) })
      if (!response.ok || !response.body || Number(response.headers.get('content-length')) > maxMediaBytes) {
        throw new Error('企业微信附件下载失败。')
      }
      const reader = response.body.getReader()
      const chunks: Uint8Array[] = []
      let length = 0
      try {
        for (;;) {
          const result = await reader.read()
          if (result.done) break
          length += result.value.length
          if (length > maxMediaBytes) throw new Error('企业微信附件超过大小限制。')
          chunks.push(result.value)
        }
      } finally { await reader.cancel().catch(() => undefined) }
      signal.throwIfAborted()
      const raw = Buffer.concat(chunks, length)
      const bytes = item.key ? decryptFile(raw, item.key) : raw
      const name = /filename="([^"]{1,240})"/i.exec(response.headers.get('content-disposition') ?? '')?.[1]
      return { bytes, name: name?.replace(/[^\p{L}\p{N} ._-]/gu, '_') || 'wecom-' + item.kind }
    },
  }
}
