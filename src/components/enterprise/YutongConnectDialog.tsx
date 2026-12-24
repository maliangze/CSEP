import * as Dialog from '@radix-ui/react-dialog'
import { LoaderCircle } from 'lucide-react'
import { useState, type FormEvent } from 'react'
import { yutongCredentialsSchema, type YutongCredentials } from '../../shared/connectors'
import yutongLogo from '../../assets/yutong-logo.png'
import '../feedback/feedback.css'
import '../../styles/connectors.css'

export function YutongConnectDialog({ busy, error, onConnect, onClose, restoreFocus }: {
  busy: boolean; error?: string;
  onConnect(credentials: YutongCredentials): Promise<boolean>; onClose(): void; restoreFocus(): void;
}): React.JSX.Element {
  const [apiKey, setApiKey] = useState('')
  const [validation, setValidation] = useState<string>()
  const submit = async (event: FormEvent): Promise<void> => {
    event.preventDefault()
    if (busy) return
    const parsed = yutongCredentialsSchema.safeParse({ apiKey })
    if (!parsed.success) { setValidation('请输入有效的宇彤云 API Key。'); return }
    setValidation(undefined)
    if (await onConnect(parsed.data)) onClose()
  }
  return <Dialog.Root open onOpenChange={open => { if (!open && !busy) onClose() }}>
    <Dialog.Portal>
      <Dialog.Overlay className="feedback-overlay" />
      <Dialog.Content asChild onInteractOutside={event => event.preventDefault()} onCloseAutoFocus={event => { event.preventDefault(); restoreFocus() }} onEscapeKeyDown={event => { if (busy) event.preventDefault() }}>
        <form className="feedback-dialog" aria-busy={busy} onSubmit={event => { void submit(event) }}>
          <img className="yutong-connect-logo" src={yutongLogo} alt="" />
          <div className="feedback-copy">
            <Dialog.Title className="feedback-title">连接宇彤云 OS</Dialog.Title>
            <Dialog.Description className="feedback-description">
              使用具有数据读取权限的员工 API Key。仅授权查询部门，不修改数据。{' '}
              <a className="yutong-key-link" href="http://dev.yuutong.cloud/ai/mcp/keys" target="_blank" rel="noopener noreferrer">获取 API Key</a>
            </Dialog.Description>
            <label className="feedback-field">员工 API Key<input type="password" autoComplete="off" placeholder="ytos_…" required maxLength={512} spellCheck={false} autoCapitalize="none" disabled={busy} value={apiKey} onChange={event => { setApiKey(event.target.value); setValidation(undefined) }} /></label>
            {validation || error ? <p className="feedback-validation" role="alert">{validation || error}</p> : null}
            {busy ? <p className="github-verifying" role="status"><LoaderCircle size={14} className="spin" aria-hidden />正在验证宇彤云连接</p> : null}
          </div>
          <div className="feedback-actions">
            <Dialog.Close asChild><button type="button" disabled={busy}>取消</button></Dialog.Close>
            <button type="submit" className="feedback-primary" disabled={busy}>{busy ? '验证中' : '连接'}</button>
          </div>
        </form>
      </Dialog.Content>
    </Dialog.Portal>
  </Dialog.Root>
}
