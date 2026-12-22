import { ImapFlow } from 'imapflow'
import { unzipSync } from 'fflate'
import nodemailer from 'nodemailer'
import type SMTPTransport from 'nodemailer/lib/smtp-transport'
import { simpleParser, type ParsedMail } from 'mailparser'
import { createHash } from 'node:crypto'
import { MAIL_ATTACHMENT_MAX_BYTES, MAIL_ATTACHMENT_MAX_COUNT, mailAttachmentNameSchema, mailServerPreset, type MailAssistantCredentials, type MailServers } from '../../src/shared/mail-assistant'
import { logger } from '../common/logger'
import { transportKind } from '../common/transport-error'
import { mailCommands, type MailRequest } from './mail-assistant-command'

const log = logger.child('mail-assistant')
// Allow for base64 and MIME overhead on top of the decoded attachment budget.
const MAX_SOURCE = 24 * 1024 * 1024
const MAX_HTML = 2 * 1024 * 1024
const MAX_UID = 0xffffffff
const messageId = /^<[^<>\s\p{Cc}]{1,990}>$/u
const untrustedCertificateCodes = new Set([
  'SELF_SIGNED_CERT_IN_CHAIN', 'DEPTH_ZERO_SELF_SIGNED_CERT', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'UNABLE_TO_GET_ISSUER_CERT', 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY', 'CERT_UNTRUSTED',
])
const mailTimeoutCodes = new Set(['CONNECT_TIMEOUT', 'GREETING_TIMEOUT', 'UPGRADE_TIMEOUT', 'ETIMEOUT'])
export interface MailPreparedAttachment { filename: string; content: Buffer }

export class MailError extends Error {
  constructor(readonly kind: 'auth' | 'network' | 'mail' | 'uncertain', message: string, readonly notExecuted = false) { super(message); this.name = 'MailError' }
}
export function mailFailure(error: unknown): MailError {
  if (error instanceof MailError) return error
  const value = error as { authenticationFailed?: boolean; code?: string }
  if (value?.authenticationFailed === true || value?.code === 'EAUTH') return new MailError('auth', '邮箱验证未通过，请检查邮箱地址、授权码及 IMAP/SMTP 服务是否已开启。')
  return new MailError('network', '邮箱服务连接未完成，请检查网络和邮箱服务设置后重试。')
}

function connectionFailure(error: unknown, protocol: 'IMAP' | 'SMTP'): MailError {
  const failure = mailFailure(error)
  if (error instanceof MailError) return failure
  const fields = error as { code?: string; originalCode?: string; tlsFailed?: boolean } | null | undefined
  const code = fields?.originalCode ?? fields?.code ?? ''
  const service = protocol === 'IMAP' ? 'IMAP 收件服务器' : 'SMTP 发件服务器'
  const report = (reason: string, message: string): MailError => {
    log.warn('mail connection failed', { protocol, reason })
    return new MailError(failure.kind, message)
  }
  if (failure.kind === 'auth') {
    return report('authentication', `${protocol} ${protocol === 'IMAP' ? '收件' : '发件'}服务验证未通过，请检查邮箱地址、授权码及邮箱服务是否已开启。`)
  }
  if (untrustedCertificateCodes.has(code)) {
    return report('certificate-untrusted', `${service}的证书不受信任，请检查安全软件的加密连接扫描设置或联系邮箱管理员。`)
  }
  if (code === 'ERR_TLS_CERT_ALTNAME_INVALID') {
    return report('certificate-hostname', `${service}的证书与主机名不匹配，请检查邮箱服务器地址。`)
  }
  if (code === 'CERT_HAS_EXPIRED' || code === 'CERT_NOT_YET_VALID') {
    return report('certificate-validity', `${service}的证书不在有效期内，请检查系统时间或联系邮箱管理员。`)
  }
  if (mailTimeoutCodes.has(code) || transportKind(error) === 'timeout') {
    return report('timeout', `连接 ${service}超时，请检查网络后重试。`)
  }
  if (fields?.tlsFailed === true || fields?.code === 'ETLS' || /^(?:ERR_TLS_|ERR_SSL_)/.test(code)) {
    return report('tls', `无法与 ${service}建立加密连接，请检查端口和加密方式。`)
  }
  return report('connection', `无法连接 ${service}，请检查网络和邮箱服务设置后重试。`)
}

function servers(credentials: MailAssistantCredentials): MailServers {
  const configured = credentials.servers ?? mailServerPreset(credentials.email)?.servers
  if (!configured) throw new MailError('mail', '请填写 IMAP 和 SMTP 服务器设置。')
  return configured
}

// Inspect only the ZIP directory, never decompress an incoming workbook.
function isWorkbook(content: Buffer): boolean {
  if (content.length < 4 || content.readUInt32LE() !== 0x04034b50) return false
  const entries = new Set<string>()
  try {
    unzipSync(content, { filter: entry => {
      if (entries.size >= 2048 || entries.has(entry.name)) throw new Error('Invalid workbook directory')
      entries.add(entry.name)
      return false
    } })
  } catch { return false }
  return entries.has('[Content_Types].xml') && entries.has('xl/workbook.xml') &&
    entries.has('_rels/.rels') && !entries.has('xl/vbaProject.bin')
}

function prepareForward(parsed: ParsedMail, data: Extract<MailRequest, { method: 'message.forward' }>['data']) {
  if (parsed.textConversionError || (!parsed.text && parsed.html)) {
    throw new MailError('mail', '原邮件正文无法完整转换为纯文本，请在邮箱中转发。')
  }
  if (parsed.attachments.length > MAIL_ATTACHMENT_MAX_COUNT) throw new MailError('mail', '原邮件附件超过 10 个，请在邮箱中转发。')
  let remaining = MAIL_ATTACHMENT_MAX_BYTES
  const attachments = parsed.attachments.map((part, index) => {
    const name = mailAttachmentNameSchema.safeParse(part.filename || `attachment-${index + 1}`)
    if (!name.success || !Buffer.isBuffer(part.content) || part.content.length !== part.size) {
      throw new MailError('mail', '原邮件附件名称或内容异常，请在邮箱中转发。')
    }
    remaining -= part.content.length
    if (remaining < 0) throw new MailError('mail', '原邮件附件合计超过 15 MiB，请在邮箱中转发。')
    const candidate = parsed.subject?.trim()
    const restore = parsed.attachments.length === 1 && name.data === 'source' && candidate &&
      /^.+\.xlsx$/i.test(candidate) && mailAttachmentNameSchema.safeParse(candidate).success && isWorkbook(part.content)
    return { filename: restore ? candidate : name.data, content: part.content }
  })
  const original = parsed.subject || '（无主题）'
  const subject = /^fwd?:/i.test(original) ? original : `Fwd: ${original}`
  const header = [
    '---------- 转发邮件 ----------',
    parsed.from?.text && `发件人：${parsed.from.text}`,
    parsed.date && `日期：${parsed.date.toUTCString()}`,
    `主题：${original}`,
  ].filter(Boolean).join('\n')
  const text = [data.text, header, parsed.text].filter(Boolean).join('\n\n')
  const validated = mailCommands['message.send'].safeParse({ to: data.to, subject, text })
  if (!validated.success) throw new MailError('mail', '转发主题或正文超出发送限制，请在邮箱中转发。')
  return { outgoing: validated.data, attachments }
}

function hasClosingMultipartBoundary(source: Buffer, parsed: ParsedMail): boolean {
  const type = parsed.headers.get('content-type')
  if (!type || typeof type !== 'object' || !('params' in type) || typeof type.value !== 'string' ||
    !/^multipart\//i.test(type.value) || !type.params || typeof type.params !== 'object' || !('boundary' in type.params)) return false
  const boundary = type.params.boundary
  if (typeof boundary !== 'string' || !/^[\x20-\x7e]{1,200}$/.test(boundary)) return false
  return source.subarray(-512).toString('latin1').trimEnd().endsWith(`\r\n--${boundary}--`)
}

export class MailApi {
  constructor(private readonly clients = {
    imap: (credentials: MailAssistantCredentials) => {
      const { host, port, security } = servers(credentials).imap
      const user = !credentials.servers && host === 'imap.mail.me.com' ? credentials.email.slice(0, credentials.email.lastIndexOf('@')) : credentials.email
      return new ImapFlow({ host, port, secure: security === 'tls', doSTARTTLS: security === 'starttls',
        clientInfo: { name: 'CSEP', vendor: 'yutong' }, maxLiteralSize: MAX_SOURCE,
        auth: { user, pass: credentials.authorizationCode }, logger: false, disableAutoIdle: true,
        tls: { rejectUnauthorized: true }, connectionTimeout: 15000, greetingTimeout: 15000, socketTimeout: 30000,
      })
    },
    smtp: (credentials: MailAssistantCredentials) => {
      const { host, port, security } = servers(credentials).smtp
      return nodemailer.createTransport({ host, port, secure: security === 'tls', requireTLS: security === 'starttls',
        auth: { user: credentials.email, pass: credentials.authorizationCode }, tls: { rejectUnauthorized: true },
        connectionTimeout: 15000, greetingTimeout: 15000, socketTimeout: 30000, logger: false, debug: false,
        disableFileAccess: true, disableUrlAccess: true, forceAuth: true,
      } as SMTPTransport.Options)
    },
  }) {}

  private async imap<T>(credentials: MailAssistantCredentials, signal: AbortSignal, run: (client: ImapFlow) => Promise<T>): Promise<T> {
    signal.throwIfAborted()
    const client = this.clients.imap(credentials)
    // ImapFlow emits socket errors as well as rejecting the outstanding command.
    client.on('error', () => {})
    const close = (): void => { client.close() }
    signal.addEventListener('abort', close, { once: true })
    try {
      try { await client.connect(); signal.throwIfAborted() }
      catch (error) { throw connectionFailure(signal.aborted ? signal.reason : error, 'IMAP') }
      return await run(client)
    } finally { signal.removeEventListener('abort', close); client.close() }
  }
  private async smtp<T>(credentials: MailAssistantCredentials, signal: AbortSignal, run: (client: ReturnType<typeof nodemailer.createTransport>) => Promise<T>): Promise<T> {
    signal.throwIfAborted()
    const client = this.clients.smtp(credentials)
    const close = (): void => { client.close() }
    let rejectAbort!: (reason: unknown) => void
    const aborted = new Promise<never>((_, reject) => { rejectAbort = reject })
    const abort = (): void => { close(); rejectAbort(signal.reason) }
    signal.addEventListener('abort', abort, { once: true })
    try { return await Promise.race([run(client), aborted]) }
    finally { signal.removeEventListener('abort', abort); close() }
  }
  async verify(credentials: MailAssistantCredentials, signal: AbortSignal): Promise<void> {
    await this.imap(credentials, signal, client => this.openMailbox(client, 'INBOX'))
    try {
      await this.smtp(credentials, signal, client => client.verify())
      signal.throwIfAborted()
    } catch (error) { throw connectionFailure(signal.aborted ? signal.reason : error, 'SMTP') }
  }
  private async openMailbox(client: ImapFlow, folder: string) {
    try { return await client.mailboxOpen(folder, { readOnly: true }) }
    catch (error) {
      const response = error as { responseStatus?: unknown; responseText?: unknown } | null | undefined
      if (response?.responseStatus !== 'NO' && response?.responseStatus !== 'BAD') throw error
      const unsafeLogin = typeof response.responseText === 'string' && /\bunsafe login\b/i.test(response.responseText)
      log.warn('mailbox open rejected', { reason: unsafeLogin ? 'unsafe-login' : 'server-rejected' })
      throw new MailError('mail', unsafeLogin
        ? '邮箱服务拒绝打开文件夹。请在网页版邮箱检查第三方客户端访问设置。'
        : '邮箱服务拒绝打开文件夹，请确认文件夹存在且允许访问。')
    }
  }
  private async source(client: ImapFlow, uid: number, signal: AbortSignal) {
    const metadata = await client.fetchOne(uid, { uid: true, size: true, envelope: true, flags: true }, { uid: true })
    signal.throwIfAborted()
    if (!metadata || metadata.uid !== uid) throw new MailError('mail', '未找到邮件，请重新查询邮件列表。')
    if (typeof metadata.size !== 'number' || !Number.isSafeInteger(metadata.size) || metadata.size < 1) throw new MailError('mail', '未能确认邮件大小，请稍后重试。')
    if (metadata.size > MAX_SOURCE) throw new MailError('mail', '邮件原文超过 24 MiB，请在邮箱中处理。')
    // Some servers return an empty or shortened literal for a partial BODY.PEEK[].
    // Retry the read once without a range. Never combine potentially overlapping fragments.
    for (const source of [{ start: 0, maxLength: metadata.size + 1 }, true] as const) {
      signal.throwIfAborted()
      const full = await client.fetchOne(uid, { uid: true, source }, { uid: true })
      signal.throwIfAborted()
      if (full && full.uid !== uid) throw new MailError('mail', '返回的邮件标识不一致，请重新查询邮件列表。')
      const bytes = full && full.source
      if (Buffer.isBuffer(bytes) && bytes.length > 0 && bytes.length <= MAX_SOURCE &&
        (bytes.length === metadata.size || source === true)) {
        let parsed: ParsedMail
        try {
          parsed = await simpleParser(bytes, { skipHtmlToText: false, skipTextToHtml: true, skipImageLinks: true, maxHtmlLengthToParse: MAX_HTML })
        } catch { throw new MailError('mail', '无法解析原邮件，请在邮箱中处理。') }
        if (bytes.length === metadata.size) return { metadata, parsed }
        // A server may underreport RFC822.SIZE. Require a complete outer MIME delimiter.
        if (bytes.length > metadata.size && hasClosingMultipartBoundary(bytes, parsed)) {
          log.warn('mail source size mismatch', { expectedBytes: metadata.size, receivedBytes: bytes.length })
          return { metadata, parsed }
        }
      }
      log.warn('mail source incomplete', { mode: source === true ? 'full' : 'range', expectedBytes: metadata.size, receivedBytes: bytes ? bytes.length : null })
      if (bytes && bytes.length > MAX_SOURCE) break
    }
    throw new MailError('mail', '未能完整读取原邮件及附件，请在邮箱中检查原邮件。')
  }
  private async send(credentials: MailAssistantCredentials, data: { to: string[]; cc?: string[]; subject: string; text: string; inReplyTo?: string; references?: string[] }, signal: AbortSignal, attachments: MailPreparedAttachment[]): Promise<unknown> {
    return this.smtp(credentials, signal, async client => {
      try {
        const options = { ...data, attachments, from: credentials.email, disableFileAccess: true, disableUrlAccess: true, signal }
        const info = await client.sendMail(options)
        const submitted = [...data.to, ...(data.cc ?? [])]
        const accepted = submitted.filter(address => Array.isArray(info.accepted) && info.accepted.includes(address))
        const rejected = submitted.filter(address => !accepted.includes(address))
        if (!accepted.length) throw new MailError('uncertain', '邮件提交结果尚未确认，请在邮箱中核实，勿自动重发。')
        return { message_id: String(info.messageId).slice(0, 998), accepted, rejected, status: 'submitted' }
      } catch (error) {
        const failure = mailFailure(error)
        if (failure.kind === 'auth') throw failure
        const smtp = error as { responseCode?: number }
        if (smtp?.responseCode && smtp.responseCode >= 400 && smtp.responseCode < 600) throw new MailError('mail', '邮箱服务器拒绝了本次邮件提交，请检查收件地址或发送限制。')
        throw new MailError('uncertain', '邮件提交结果尚未确认，请在邮箱中核实，勿自动重发。')
      }
    })
  }
  async execute(credentials: MailAssistantCredentials, request: MailRequest, signal: AbortSignal, attachments: MailPreparedAttachment[] = []): Promise<unknown> {
    if (request.method === 'attachment.inspect') throw new MailError('mail', '请通过邮件助手的任务文件权限检查附件。')
    if (request.method === 'message.send' || request.method === 'message.reply') {
      const declared = request.data.attachments ?? []
      if (declared.length !== attachments.length || declared.some((file, index) => {
        const prepared = attachments[index]
        return !Buffer.isBuffer(prepared.content) || prepared.filename !== file.filename || prepared.content.length !== file.size ||
          createHash('sha256').update(prepared.content).digest('hex') !== file.sha256
      })) throw new MailError('mail', '附件未经验证或内容已变化，请重新检查并确认发送。')
    }
    if (request.method === 'identity.whoami') return { email: credentials.email, transport: 'IMAP/SMTP' }
    if (request.method === 'message.send') {
      const { to, cc, subject, text } = request.data
      return this.send(credentials, { to, cc, subject, text }, signal, attachments)
    }
    const result = await this.imap(credentials, signal, async client => {
      if (request.method === 'folder.list') {
        const folders = await client.list()
        return { folders: folders.slice(0, 100).map(v => ({ path: v.path, name: v.name, special_use: v.specialUse, selectable: !v.flags.has('\\Noselect') })), truncated: folders.length > 100 }
      }
      const { data } = request
      const mailbox = await this.openMailbox(client, data.folder)
      if (typeof mailbox.uidValidity !== 'bigint' || mailbox.uidValidity < 1n) throw new MailError('mail', '邮箱服务未返回有效的文件夹索引，请稍后重试。')
      const validity = mailbox.uidValidity.toString()
      if (data.uid_validity && data.uid_validity !== validity) throw new MailError('mail', '邮箱索引已更新，请重新查询邮件列表。')
      if (request.method === 'message.list' || request.method === 'message.search') {
        const { data: page } = request
        const empty = { folder: page.folder, uid_validity: validity, messages: [], next_before_uid: null }
        if (mailbox.exists === 0) return empty
        let high = page.before_uid === undefined ? undefined : page.before_uid - 1
        if (Number.isInteger(mailbox.uidNext) && mailbox.uidNext >= 1 && mailbox.uidNext <= MAX_UID) {
          high = Math.min(high ?? MAX_UID, mailbox.uidNext - 1)
        }
        if (high === undefined) {
          // Some IMAP servers omit UIDNEXT from EXAMINE. Fetch only the final message's UID.
          const latest = await client.fetchOne('*', { uid: true })
          signal.throwIfAborted()
          if (!latest || !Number.isInteger(latest.uid) || latest.uid < 1 || latest.uid > MAX_UID) {
            throw new MailError('mail', '未能取得最新邮件的索引，请稍后重试。')
          }
          high = latest.uid
        }
        if (high < 1) return empty
        // Search only one bounded UID window. Empty pages can still have a next cursor.
        const low = Math.max(1, high - 199)
        const found = await client.search({
          uid: `${low}:${high}`,
          ...(request.method === 'message.search' && request.data.query !== undefined ? { text: request.data.query } : {}),
          ...(request.method === 'message.search' && request.data.unread !== undefined ? { seen: !request.data.unread } : {}),
        }, { uid: true })
        if (!Array.isArray(found) || found.length > 200 || found.some(v => !Number.isInteger(v) || v < low || v > high)) throw new MailError('mail', '邮件查询结果异常，请重试。')
        const sorted = [...new Set(found)].sort((a, b) => b - a)
        const ids = sorted.slice(0, page.limit)
        const messages = ids.length ? await client.fetchAll(ids.join(','), { uid: true, envelope: true, flags: true, size: true }, { uid: true }) : []
        const cursor = sorted.length > page.limit ? ids.at(-1)! : low
        return { folder: page.folder, uid_validity: validity, messages: messages.sort((a, b) => b.uid - a.uid).map(v => ({ uid: v.uid, subject: v.envelope?.subject?.slice(0, 1000), from: v.envelope?.from?.slice(0, 20), to: v.envelope?.to?.slice(0, 20), date: v.envelope?.date, unread: !v.flags?.has('\\Seen'), size: v.size })), next_before_uid: cursor > 1 ? cursor : null, scanned_uid_range: [low, high] }
      }
      const { metadata, parsed } = await this.source(client, request.data.uid, signal)
      signal.throwIfAborted()
      if (request.method === 'message.forward') return prepareForward(parsed, request.data)
      if (request.method === 'message.reply') {
        const targets = (metadata.envelope?.replyTo?.length ? metadata.envelope.replyTo : metadata.envelope?.from)?.map(v => v.address)
        const subject = /^re:/i.test(parsed.subject ?? '') ? parsed.subject! : `Re: ${parsed.subject ?? ''}`
        const validated = mailCommands['message.send'].safeParse({ to: targets, subject, text: request.data.text })
        if (!validated.success || !parsed.messageId || !messageId.test(parsed.messageId)) throw new MailError('mail', '原邮件缺少有效的回复地址或邮件标识，请在邮箱中回复。')
        const expected = [...new Set(validated.data.to)].sort()
        if (JSON.stringify(expected) !== JSON.stringify([...new Set(request.data.to)].sort())) throw new MailError('mail', '回复地址与确认的收件地址不一致，请重新读取原邮件并确认收件人。')
        const refs = [typeof parsed.references === 'string' ? parsed.references : parsed.references ?? []].flat().filter(v => messageId.test(v)).slice(-19)
        return { outgoing: { ...validated.data, inReplyTo: parsed.messageId, references: [...refs, parsed.messageId] }, attachments }
      }
      const text = parsed.text ?? ''
      return { folder: data.folder, uid_validity: validity, uid: metadata.uid, subject: parsed.subject, from: metadata.envelope?.from, reply_to: metadata.envelope?.replyTo, to: metadata.envelope?.to, date: metadata.envelope?.date,
        text: text.slice(0, 100000), text_truncated: text.length > 100000,
        attachments: parsed.attachments.slice(0, 100).map(v => ({ filename: v.filename, content_type: v.contentType, size: v.size })), attachments_truncated: parsed.attachments.length > 100,
      }
    }).catch(error => {
      if (request.method !== 'message.forward' && request.method !== 'message.reply') throw error
      const failure = mailFailure(error)
      throw new MailError(failure.kind === 'auth' ? 'auth' : 'mail', `邮件未发送。${failure.message}`, true)
    })
    if ('outgoing' in result && result.outgoing) {
      signal.throwIfAborted()
      return this.send(credentials, result.outgoing, signal, result.attachments)
    }
    return result
  }
}
