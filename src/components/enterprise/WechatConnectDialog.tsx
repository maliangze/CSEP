import * as Dialog from '@radix-ui/react-dialog'
import { ExternalLink, QrCode } from 'lucide-react'
import qrcode from 'qrcode-generator'
import { useCallback, useEffect, useRef, useState } from 'react'
import { resolveTaskModel } from '../../shared/model-preferences'
import { useModelPreference } from '../workspace/model-preference-scope'
import type { WechatConnectorState, WechatScanDisplay, WechatScanProgress } from '../../shared/wechat-connector'
import '../feedback/feedback.css'

const failure = '微信授权操作失败，请重试。'
const modelLoadFailure = '回复模型加载失败，请重试。'
const progressText = {
  waiting: '等待微信扫码', scanned: '请在手机上确认授权', need_pin: '等待微信验证码', expired: '绑定已过期，请重新生成二维码。',
  unsupported_region: '暂不支持该微信登录区域。', already_bound: '微信已绑定其他客户端，请先在微信中处理原绑定。', awaiting_consent: '手机已确认授权，正在绑定…',
} satisfies Record<WechatScanProgress['state'], string>

export function wechatQrImage(payload: string): string {
  const qr = qrcode(0, 'M')
  const bytes = new TextEncoder().encode(payload)
  qr.addData(String.fromCharCode(...bytes), 'Byte')
  qr.make()
  return qr.createDataURL(5, 20)
}

export function WechatConnectDialog({ onClose, onBound, restoreFocus }: {
  onClose(): void; onBound(state?: WechatConnectorState): void; restoreFocus(): void;
}): React.JSX.Element {
  const active = useRef<string>()
  const attempted = useRef<string>()
  const bound = useRef(false)
  const pinInput = useRef<HTMLInputElement>(null)
  const [display, setDisplay] = useState<Omit<WechatScanDisplay, 'qrPayload'>>()
  const [deadline, setDeadline] = useState<number>()
  const [qrImage, setQrImage] = useState<string>()
  const [progress, setProgress] = useState<WechatScanProgress>()
  const [busy, setBusy] = useState(true)
  const [issue, setIssue] = useState<string>()
  const [canRetryModel, setCanRetryModel] = useState(false)
  const { defaultModelId } = useModelPreference()
  const scanId = display?.scanId
  const step = progress?.state
  const committing = busy && step === 'awaiting_consent'

  useEffect(() => {
    if (!deadline || committing || step === 'expired') return
    const timer = setTimeout(() => {
      setDisplay(undefined); setQrImage(undefined); setIssue(undefined); setProgress({ state: 'expired' })
    }, Math.max(0, deadline - Date.now()))
    return () => clearTimeout(timer)
  }, [deadline, committing, step])

  useEffect(() => { if (step === 'need_pin') pinInput.current?.focus() }, [step])

  useEffect(() => {
    if (!scanId || (step !== 'waiting' && step !== 'scanned')) return
    let closed = false
    let timer: ReturnType<typeof setTimeout>
    let delay = 500
    const poll = async () => {
      try {
        const reply = await window.electronAPI.pollWechatScan(scanId)
        if (closed || active.current !== scanId) return
        if (!reply.success || !reply.data) throw new Error(reply.error?.message || failure)
        setIssue(undefined)
        setProgress(reply.data)
        if (reply.data.state !== 'waiting' && reply.data.state !== 'scanned' && reply.data.state !== 'need_pin') {
          setQrImage(undefined)
          setDisplay(undefined)
        }
        delay = 500
        if (reply.data.state !== step) return
      } catch (error) {
        if (closed || active.current !== scanId) return
        setIssue(error instanceof Error ? error.message : failure)
        delay = Math.min(delay * 2, 5000)
      }
      timer = setTimeout(() => { void poll() }, delay)
    }
    timer = setTimeout(() => { void poll() }, delay)
    return () => { closed = true; clearTimeout(timer) }
  }, [scanId, step])

  const begin = useCallback(async (): Promise<void> => {
    const previous = active.current
    const id = crypto.randomUUID()
    active.current = id
    setBusy(true); setIssue(undefined); setProgress(undefined); setDisplay(undefined); setQrImage(undefined); setDeadline(undefined)
    try {
      if (previous) await window.electronAPI.cancelWechatScan(previous)
      if (active.current !== id) return
      const reply = await window.electronAPI.beginWechatScan(id)
      if (active.current !== id) return
      if (!reply.success || !reply.data) { setIssue(reply.error?.message || failure); return }
      const { qrPayload, ...presentation } = reply.data
      const image = wechatQrImage(qrPayload)
      setQrImage(image); setDisplay(presentation); setDeadline(presentation.expiresAt); setProgress({ state: 'waiting' })
    } catch { if (active.current === id) setIssue(failure) }
    finally { if (active.current === id) setBusy(false) }
  }, [])

  useEffect(() => {
    // Defer the first request so a Strict Mode mount probe never starts a second scan.
    const timer = setTimeout(() => { void begin() }, 0)
    return () => {
      clearTimeout(timer)
      const id = active.current
      active.current = undefined
      if (id) void window.electronAPI.cancelWechatScan(id).catch(() => undefined)
    }
  }, [begin])

  async function submitPin(event: React.FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault()
    const pin = new FormData(event.currentTarget).get('pin')
    event.currentTarget.reset()
    const id = active.current
    if (busy || !id || typeof pin !== 'string' || !/^\d{1,12}$/.test(pin)) return
    setBusy(true); setIssue(undefined)
    try {
      const reply = await window.electronAPI.pollWechatScan(id, pin)
      if (active.current !== id) return
      if (!reply.success || !reply.data) { setIssue(reply.error?.message || failure); return }
      if (deadline && Date.now() >= deadline) { setDisplay(undefined); setQrImage(undefined); setProgress({ state: 'expired' }); return }
      setProgress(reply.data)
      if (!['waiting', 'scanned', 'need_pin'].includes(reply.data.state)) { setDisplay(undefined); setQrImage(undefined) }
    } catch { if (active.current === id) setIssue(failure) }
    finally { if (active.current === id) setBusy(false) }
  }

  const confirm = useCallback(async (): Promise<void> => {
    const id = active.current
    if (!id || busy || step !== 'awaiting_consent') return
    attempted.current = id
    setBusy(true); setIssue(undefined); setCanRetryModel(false)
    let submitted = false
    try {
      const models = await window.electronAPI.getEnabledModels('general')
      if (active.current !== id) return
      if (!models.success || !models.data) { setIssue(models.error?.message || modelLoadFailure); setCanRetryModel(true); return }
      const modelId = resolveTaskModel(models.data.map(model => model.modelId), defaultModelId)
      if (!modelId) { setIssue('当前账号没有可用的微信回复模型。'); return }
      if (deadline && Date.now() >= deadline) { setProgress({ state: 'expired' }); return }
      submitted = true
      const result = await window.electronAPI.confirmWechatBinding(id, modelId, true, 'full-local', true)
      if (active.current !== id) return
      if (!result.success) { setIssue(result.error?.message || failure); return }
      bound.current = true
      active.current = undefined
      onBound(result.data)
    } catch {
      if (active.current === id) { setIssue(submitted ? failure : modelLoadFailure); setCanRetryModel(!submitted) }
    }
    finally { if (active.current === id) setBusy(false) }
  }, [busy, deadline, defaultModelId, onBound, step])

  useEffect(() => {
    if (step === 'awaiting_consent' && active.current && attempted.current !== active.current) void confirm()
  }, [confirm, step])

  async function backup(): Promise<void> {
    const id = active.current
    if (!id || !display?.hasBackupLink) return
    try {
      const result = await window.electronAPI.openWechatBackup(id)
      if (active.current === id && !result.success) setIssue(result.error?.message || failure)
    } catch { if (active.current === id) setIssue(failure) }
  }

  const waiting = step === 'waiting' || step === 'scanned'
  const canRegenerate = !busy && (!display && step !== 'awaiting_consent')
  return <Dialog.Root open onOpenChange={open => { if (!open && !committing) onClose() }}>
    <Dialog.Portal><Dialog.Overlay className="feedback-overlay" />
      <Dialog.Content className="feedback-dialog" onInteractOutside={event => event.preventDefault()}
        onEscapeKeyDown={event => { if (committing) event.preventDefault() }}
        onCloseAutoFocus={event => { event.preventDefault(); if (!bound.current) restoreFocus() }}>
        <QrCode size={24} aria-hidden />
        <div className="feedback-copy">
          <Dialog.Title className="feedback-title">连接个人微信 ClawBot</Dialog.Title>
          <Dialog.Description className="feedback-description">请用要绑定的微信扫码并在手机上确认。绑定后，该账号可发送任务、接收回复，并使用会话授权的工具和连接器。</Dialog.Description>
          {!progress && busy ? <p className="wechat-scan-status" role="status">正在生成微信绑定二维码…</p> : null}
          {progress && (step !== 'awaiting_consent' || !issue) ? <p className="wechat-scan-status" role="status">{progressText[progress.state]}</p> : null}
          {waiting && qrImage ? <img className="wechat-qr" src={qrImage} alt="微信绑定二维码" /> : null}
          {waiting && display?.hasBackupLink ? <button className="ent-btn ghost" type="button" onClick={() => { void backup() }}><ExternalLink size={14} aria-hidden />打开备用链接</button> : null}
          {step === 'need_pin' ? <form id="wechat-pin-form" onSubmit={event => { void submitPin(event) }}>
            <label className="feedback-field">微信验证码<input ref={pinInput} name="pin" type="password" inputMode="numeric" autoComplete="off" pattern="[0-9]{1,12}" maxLength={12} required disabled={busy} /></label>
          </form> : null}
          {issue ? <p className="feedback-validation" role="alert">{issue}</p> : null}
        </div>
        <div className="feedback-actions">
          <Dialog.Close asChild><button type="button" disabled={committing}>取消</button></Dialog.Close>
          {canRegenerate ? <button type="button" className="feedback-primary" onClick={() => { void begin() }}>重新生成二维码</button> : null}
          {step === 'need_pin' ? <button type="submit" form="wechat-pin-form" className="feedback-primary" disabled={busy}>{busy ? '验证中' : '验证'}</button> : null}
          {step === 'awaiting_consent' && canRetryModel && !busy ? <button type="button" className="feedback-primary" onClick={() => { void confirm() }}>重试加载模型</button> : null}
        </div>
      </Dialog.Content>
    </Dialog.Portal>
  </Dialog.Root>
}
