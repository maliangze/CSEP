import * as Dialog from '@radix-ui/react-dialog'
import { ExternalLink, QrCode } from 'lucide-react'
import qrcode from 'qrcode-generator'
import { useEffect, useRef, useState } from 'react'
import type { ModelCatalogEntry } from '../../shared/model-catalog-contracts'
import { DEFAULT_WECHAT_PERMISSION, wechatPermissionPreset, type WechatScanDisplay, type WechatScanProgress } from '../../shared/wechat-connector'
import { RUN_PERMISSIONS } from '../../features/enterprise/run-settings'
import '../feedback/feedback.css'

const failure = '微信授权操作失败，请重试。'
const modelLoadFailure = '回复模型加载失败，请重试。'
const progressText = {
  waiting: '等待微信扫码', scanned: '请在手机上确认授权', need_pin: '等待微信验证码', expired: '绑定已过期，请重新生成二维码。',
  unsupported_region: '暂不支持该微信登录区域。', already_bound: '微信已绑定其他客户端，请先在微信中处理原绑定。', awaiting_consent: '确认放行的微信账号',
} satisfies Record<WechatScanProgress['state'], string>

export function wechatQrImage(payload: string): string {
  const qr = qrcode(0, 'M')
  const bytes = new TextEncoder().encode(payload)
  qr.addData(String.fromCharCode(...bytes), 'Byte')
  qr.make()
  return qr.createDataURL(5, 20)
}

export function WechatConnectDialog({ onClose, onBound, restoreFocus }: {
  onClose(): void; onBound(state?: import('../../shared/wechat-connector').WechatConnectorState): void; restoreFocus(): void;
}): React.JSX.Element {
  const active = useRef<string>()
  const [display, setDisplay] = useState<Omit<WechatScanDisplay, 'qrPayload'>>()
  const [deadline, setDeadline] = useState<number>()
  const [qrImage, setQrImage] = useState<string>()
  const [progress, setProgress] = useState<WechatScanProgress>()
  const [busy, setBusy] = useState(false)
  const [issue, setIssue] = useState<string>()
  const [models, setModels] = useState<ModelCatalogEntry[]>()
  const [modelIssue, setModelIssue] = useState<string>()
  const [modelRetry, setModelRetry] = useState(0)
  const [modelId, setModelId] = useState('')
  const [permissionPreset, setPermissionPreset] = useState(DEFAULT_WECHAT_PERMISSION)
  const [allowed, setAllowed] = useState(false)
  const [fullFileAccessAllowed, setFullFileAccessAllowed] = useState(false)
  const requiresFullFileAccessConsent = permissionPreset === 'full-local'
  const canConfirm = models?.some(model => model.modelId === modelId) && allowed && (!requiresFullFileAccessConsent || fullFileAccessAllowed)

  useEffect(() => () => {
    const id = active.current
    active.current = undefined
    if (id) void window.electronAPI.cancelWechatScan(id).catch(() => undefined)
  }, [])

  useEffect(() => {
    if (!deadline) return
    const timer = setTimeout(() => {
      setDisplay(undefined); setQrImage(undefined); setIssue(undefined); setProgress({ state: 'expired' })
    }, Math.max(0, deadline - Date.now()))
    return () => clearTimeout(timer)
  }, [deadline])

  const scanId = display?.scanId
  const step = progress?.state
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

  useEffect(() => {
    if (step !== 'awaiting_consent') return
    let closed = false
    void window.electronAPI.getEnabledModels('general').then(result => {
      if (closed) return
      if (result.success && result.data) setModels(result.data)
      else setModelIssue(result.error?.message || modelLoadFailure)
    }).catch(() => { if (!closed) setModelIssue(modelLoadFailure) })
    return () => { closed = true }
  }, [step, modelRetry])

  function retryModels(): void {
    setModelIssue(undefined)
    setModelRetry(current => current + 1)
  }

  async function begin(): Promise<void> {
    if (busy) return
    const previous = active.current
    const id = crypto.randomUUID()
    active.current = id
    setBusy(true); setIssue(undefined); setProgress(undefined); setDisplay(undefined); setQrImage(undefined); setDeadline(undefined)
    setModels(undefined); setModelIssue(undefined); setModelId(''); setPermissionPreset(DEFAULT_WECHAT_PERMISSION); setAllowed(false)
    setFullFileAccessAllowed(false)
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
  }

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
      if (deadline && Date.now() >= deadline) { setProgress({ state: 'expired' }); return }
      setProgress(reply.data)
      if (!['waiting', 'scanned', 'need_pin'].includes(reply.data.state)) { setDisplay(undefined); setQrImage(undefined) }
    } catch { if (active.current === id) setIssue(failure) }
    finally { if (active.current === id) setBusy(false) }
  }

  async function confirm(): Promise<void> {
    const id = active.current
    if (busy || !id || !canConfirm) return
    setBusy(true); setIssue(undefined)
    try {
      const result = await window.electronAPI.confirmWechatBinding(id, modelId, true, permissionPreset, requiresFullFileAccessConsent && fullFileAccessAllowed ? true : undefined)
      if (active.current !== id) return
      if (!result.success) { setIssue(result.error?.message || failure); return }
      onBound(result.data)
    } catch { if (active.current === id) setIssue(failure) }
    finally { if (active.current === id) setBusy(false) }
  }

  async function backup(): Promise<void> {
    const id = active.current
    if (!id || !display?.hasBackupLink) return
    try {
      const result = await window.electronAPI.openWechatBackup(id)
      if (active.current === id && !result.success) setIssue(result.error?.message || failure)
    } catch { if (active.current === id) setIssue(failure) }
  }

  const waiting = step === 'waiting' || step === 'scanned'
  const canGenerate = !display && step !== 'awaiting_consent'
  const committing = busy && step === 'awaiting_consent'
  return <Dialog.Root open onOpenChange={open => { if (!open && !committing) onClose() }}>
    <Dialog.Portal><Dialog.Overlay className="feedback-overlay" />
      <Dialog.Content className="feedback-dialog" onInteractOutside={event => event.preventDefault()}
        onCloseAutoFocus={event => { event.preventDefault(); restoreFocus() }}>
        <QrCode size={24} aria-hidden />
        <div className="feedback-copy">
          <Dialog.Title className="feedback-title">连接个人微信 ClawBot</Dialog.Title>
          <Dialog.Description className="feedback-description">绑定后会新建一个普通会话。此微信账号可使用该会话授权的工具、文件和已启用的连接器。原有审批仍然有效。</Dialog.Description>
          {progress ? <p className="wechat-scan-status" role="status">{progressText[progress.state]}</p> : null}
          {waiting && qrImage ? <img className="wechat-qr" src={qrImage} alt="微信绑定二维码" /> : null}
          {waiting && display?.hasBackupLink ? <button className="ent-btn ghost" type="button" onClick={() => { void backup() }}><ExternalLink size={14} aria-hidden />打开备用链接</button> : null}
          {step === 'need_pin' ? <form id="wechat-pin-form" onSubmit={event => { void submitPin(event) }}>
            <label className="feedback-field">微信验证码<input name="pin" type="password" inputMode="numeric" autoComplete="off" pattern="[0-9]{1,12}" maxLength={12} required disabled={busy} /></label>
          </form> : null}
          {progress?.state === 'awaiting_consent' ? <>
            <p>请在手机微信上核对刚才授权的账号。</p>
            <p className="feedback-description"><strong>首次发送：</strong>绑定成功后，请在手机微信的 ClawBot 聊天里发一条消息（例如「你好」）。CSEP 收到后才能向该聊天发送消息和附件，无需每次都先发。</p>
            <label className="feedback-field">回复模型<select disabled={busy || !models?.length} value={modelId} onChange={event => setModelId(event.target.value)}>
              <option value="">{modelIssue ? '模型加载失败' : !models ? '正在加载模型…' : models.length ? '请选择模型' : '当前账号没有可用的回复模型'}</option>
              {models?.map(model => <option key={model.modelId} value={model.modelId}>{model.displayName}{model.vision === true ? '（支持识图）' : ''}</option>)}
            </select></label>
            <label className="feedback-field">文件权限<select disabled={busy} value={permissionPreset} onChange={event => {
              const parsed = wechatPermissionPreset.safeParse(event.currentTarget.value)
              if (parsed.success) {
                setPermissionPreset(parsed.data)
                setFullFileAccessAllowed(false)
              }
            }}>
              {RUN_PERMISSIONS.map(option => <option key={option.id} value={option.id}>{option.label}</option>)}
            </select></label>
            <label className="feedback-checkbox"><input type="checkbox" checked={allowed} disabled={busy} onChange={event => setAllowed(event.target.checked)} />允许该账号发任务并接收回复</label>
            {requiresFullFileAccessConsent ? <label className="feedback-checkbox"><input type="checkbox" checked={fullFileAccessAllowed} disabled={busy} onChange={event => setFullFileAccessAllowed(event.target.checked)} />允许该微信账号读取和修改工作区外可访问的本机文件，授权持续到解绑。</label> : null}
          </> : null}
          {step === 'awaiting_consent' && modelIssue ? <p className="feedback-validation" role="alert">{modelIssue}</p> : null}
          {issue ? <p className="feedback-validation" role="alert">{issue}</p> : null}
        </div>
        <div className="feedback-actions">
          <Dialog.Close asChild><button type="button" disabled={committing}>取消</button></Dialog.Close>
          {canGenerate ? <button type="button" className="feedback-primary" disabled={busy} onClick={() => { void begin() }}>{busy ? '生成中' : '生成绑定二维码'}</button> : null}
          {step === 'need_pin' ? <button type="submit" form="wechat-pin-form" className="feedback-primary" disabled={busy}>{busy ? '验证中' : '验证'}</button> : null}
          {step === 'awaiting_consent' && (modelIssue
            ? <button type="button" className="feedback-primary" onClick={retryModels}>重试加载模型</button>
            : <button type="button" className="feedback-primary" disabled={busy || !canConfirm} onClick={() => { void confirm() }}>{busy ? '绑定中' : '确认绑定'}</button>)}
        </div>
      </Dialog.Content>
    </Dialog.Portal>
  </Dialog.Root>
}
