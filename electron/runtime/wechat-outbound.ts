import { createHash } from 'node:crypto'
import { z } from 'zod'
import { WECHAT_SEND_TOOL } from '../../src/shared/wechat-connector'
import { scheduledWechatTarget } from '../../src/shared/scheduled-wechat-delivery'
import { redactText } from '../common/redact'
import type { ScheduledToolExecution } from '../domain/connectors'
import type { ScheduledWechatItem } from '../domain/scheduled-wechat-delivery'
import { wechatText } from '../domain/wechat-inbox'
import { AppError } from '../errors/app-error'
import { WechatOutboundUnavailableError, WechatOutboundUncertainError } from '../errors/wechat-outbound-error'
import { bindConversationWechatFiles, requestsWechatFileSend, type ConversationWechatFiles, type SendWechatFile } from './conversation-wechat-files'

export const wechatSendInputSchema = z.union([
  z.strictObject({ text: wechatText }),
  z.strictObject({ path: z.string().trim().min(1).max(4096) }),
  z.strictObject({ attachmentId: z.string().trim().min(1).max(128) }),
  z.strictObject({ scheduledResultId: z.string().regex(/^[a-f0-9]{64}$/) }),
])
export type WechatSendInput = z.infer<typeof wechatSendInputSchema>
export type SendWechat = (input: WechatSendInput, signal?: AbortSignal) => Promise<{ sent: boolean; name?: string }>
export interface WechatOutboundPort extends ConversationWechatFiles {
  recipientKey?: string
  sendText(body: string, signal?: AbortSignal): Promise<boolean>
}

export function bindDesktopWechatTools(options: {
  port: WechatOutboundPort
  prompt: string
  fileAccess?: Omit<Parameters<typeof bindConversationWechatFiles>[0], 'port' | 'assertActive'>
  assertActive(signal?: AbortSignal): void
}): { maySend: boolean; sendWechat: SendWechat; sendWechatFile?: SendWechatFile } {
  const maySend = requestsWechatFileSend(options.prompt, false) &&
    !/(?:创建|新建|添加|设置|修改|编辑|配置)[^。！？\n]{0,32}定时任务|\b(?:create|set up|edit)\b[^.!?\n]{0,32}\b(?:schedule|scheduled task)\b/iu.test(options.prompt)
  const assertActive = (signal?: AbortSignal) => {
    options.assertActive(signal)
    if (!maySend) throw new AppError('INVALID_STATE', { message: '本轮用户没有要求立即发送到绑定微信，未发送。' })
  }
  const sendWechatFile = options.fileAccess ? bindConversationWechatFiles({ ...options.fileAccess,
    port: { ...options.port, fullFileAccess: true }, assertActive }) : undefined
  return { maySend, sendWechatFile, sendWechat: bindWechatSend({ port: options.port, file: sendWechatFile, assertActive }) }
}

async function submitScheduledWechat(execution: ScheduledToolExecution, recipientKey: string | undefined, identity: readonly string[],
  wechatItem: ScheduledWechatItem, signal: AbortSignal | undefined, invoke: () => Promise<unknown>, attachmentSha256?: string): Promise<void> {
  const result = await execution.submit(WECHAT_SEND_TOOL, { identity: wechatItem.kind === 'file' ? [...identity, wechatItem.nodeId, wechatItem.fileId] : identity,
    target: scheduledWechatTarget, action: 'send', wechatItem, occurrenceScoped: true,
    ...(recipientKey ? { replayIdentity: [recipientKey, ...identity] } : {}) }, signal, async () => {
    try {
      await invoke()
      return { text: '微信接口已受理，未确认送达。', isError: false, delivery: { action: 'send', target: scheduledWechatTarget, confirmation: 'submitted',
        ...(attachmentSha256 ? { attachmentSha256 } : {}) } }
    }
    catch (error) {
      if (error instanceof WechatOutboundUncertainError) throw error
      if (error instanceof WechatOutboundUnavailableError) return { text: error.userMessage, isError: true, notExecuted: true, scheduledReason: error.reason }
      if (error instanceof AppError) return { text: error.userMessage, isError: true, notExecuted: true }
      throw error
    }
  })
  if (result.executionUncertain) throw new WechatOutboundUncertainError()
  if (result.isError) throw new AppError('INVALID_STATE', { message: result.text })
}

export function bindScheduledWechatFilePort(port: WechatOutboundPort, execution: ScheduledToolExecution,
  assertActive: (signal?: AbortSignal) => void, item: Extract<ScheduledWechatItem, { kind: 'file' }>): ConversationWechatFiles {
  return { async send(load, toolSignal) {
    const deadline = AbortSignal.timeout(30_000)
    const signal = toolSignal ? AbortSignal.any([toolSignal, deadline]) : deadline
    const assertAuthorized = async (effectiveSignal: AbortSignal) => {
      assertActive(effectiveSignal)
      if (!await execution.canSendWechat?.(effectiveSignal, item)) throw new AppError('INVALID_STATE', { message: '这个文件未获微信投递授权，或本次任务已停止。' })
      assertActive(effectiveSignal)
    }
    await assertAuthorized(signal)
    // Fingerprint the exact validated bytes that will be sent, not the mutable workspace path.
    const file = await load(signal)
    const sha256 = createHash('sha256').update(file.bytes).digest('hex')
    await submitScheduledWechat(execution, port.recipientKey, ['file', sha256], item, signal, async () => {
      if (!await port.send(async transferSignal => { await assertAuthorized(transferSignal); return file }, toolSignal)) throw new WechatOutboundUncertainError()
    }, sha256)
    return true
  } }
}

export function bindWechatSend(options: {
  port: WechatOutboundPort
  file?: SendWechatFile
  assertActive(signal?: AbortSignal): void
  scheduled?: ScheduledToolExecution
}): SendWechat {
  const attemptedText = new Set<string>()
  let pending: Promise<unknown> = Promise.resolve()
  let uncertain = false
  return (input, signal) => {
    const send = pending.then(async () => {
      options.assertActive(signal)
      if (uncertain) throw new WechatOutboundUncertainError()
      const body = 'text' in input ? redactText(input.text, Infinity) : undefined
      const invoke = async () => {
        options.assertActive(signal)
        if (body !== undefined) {
          if (attemptedText.has(body)) throw new AppError('INVALID_STATE', { message: '本轮已尝试发送相同正文，请勿重复发送。' })
          attemptedText.add(body)
          if (!await options.port.sendText(body, signal)) throw new WechatOutboundUncertainError()
          return { sent: true }
        }
        if ('text' in input || !options.file) throw new AppError('INVALID_STATE', { message: '当前会话没有可用的微信文件发送权限。' })
        const receipt = await options.file(input, signal)
        if (!receipt.sent) throw new WechatOutboundUncertainError()
        return receipt
      }
      try {
        if (!options.scheduled) return await invoke()
        if (body === undefined) {
          if (!('path' in input)) throw new AppError('INVALID_ARGUMENT', { message: '定时任务只能发送本次获授权的工作区文件。' })
          await invoke()
          return { sent: true }
        }
        await submitScheduledWechat(options.scheduled, options.port.recipientKey, ['text', body], { kind: 'text', body }, signal, invoke)
        return { sent: true }
      } catch (error) {
        if (error instanceof WechatOutboundUncertainError) uncertain = true
        throw error
      }
    })
    pending = send.catch(() => undefined)
    return send
  }
}
