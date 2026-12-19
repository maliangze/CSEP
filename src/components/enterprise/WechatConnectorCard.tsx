import * as Dialog from '@radix-ui/react-dialog'
import { ArrowUpRight, CheckCircle2, FolderLock, FolderOpen, MessageCircle, Plug, Unplug } from 'lucide-react'
import { useRef, useState } from 'react'
import { WECHAT_CONNECTOR_NAME, type WechatConnectorState } from '../../shared/wechat-connector'
import { useWechatState } from '../../features/enterprise/use-wechat-state'
import { WechatConnectDialog } from './WechatConnectDialog'
import { WechatMediaButton } from './WechatMediaButton'

export const wechatConnectorName = WECHAT_CONNECTOR_NAME
export const wechatConnectorCategory = '即时通讯'
export const wechatConnectorDescription = '个人微信私聊 · 图片识别 · 附件收发'

const statusLabel = {
  loading: '读取中', unbound: '未连接', starting: '连接中', online: '在线', retrying: '正在重试',
  rebind: '需要重新扫码', capacity: '收件箱已满', error: '暂不可用', unavailable: '加密存储不可用',
} satisfies Record<WechatConnectorState['status'], string>

export function WechatConnectorCard({ onOpenConversation }: { onOpenConversation?: (taskId: string) => void }): React.JSX.Element {
  const { available, state, refresh } = useWechatState()
  const [binding, setBinding] = useState(false)
  const [firstMessage, setFirstMessage] = useState(false)
  const [unlink, setUnlink] = useState(false)
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState<string>()
  const [workspaceFailure, setWorkspaceFailure] = useState<string>()
  const action = useRef<HTMLButtonElement>(null)

  async function configureWorkspace(enable: boolean): Promise<void> {
    if (!state.taskId || busy) return
    setBusy(true); setWorkspaceFailure(undefined)
    try {
      const result = await window.electronAPI.configureWechatWorkspace(state.taskId, enable)
      if (result.success) { if (result.data) refresh(result.data) }
      else setWorkspaceFailure(result.error?.message || '未能更改微信工作区权限。')
    } catch { setWorkspaceFailure('未能更改微信工作区权限。') }
    finally { setBusy(false) }
  }

  async function disconnect(): Promise<void> {
    if (busy) return
    setBusy(true); setFailure(undefined)
    try {
      const result = await window.electronAPI.disconnectWechat()
      if (!result.success) { setFailure(result.error?.message || '微信解绑失败，请重试。'); return }
      refresh({ status: 'unbound' })
      setUnlink(false)
    } catch { setFailure('微信解绑失败，请重试。') }
    finally { setBusy(false) }
  }

  const disconnectable = !['loading', 'unbound', 'unavailable'].includes(state.status)
  const rebind = state.status === 'rebind' || state.status === 'capacity'
  const conversationId = state.sharedConversation ? state.taskId : undefined
  return <article className="connector-card" aria-label={`${wechatConnectorName}连接器`}>
    <div className="connector-card-heading">
      <span className="connector-logo wechat-logo"><MessageCircle size={25} aria-hidden /></span>
      <div><h3>{wechatConnectorName}</h3><span>{wechatConnectorCategory}</span></div>
      <span className={`connector-status${state.status === 'online' ? ' connected' : ''}`} role="status">{available ? statusLabel[state.status] : '仅限桌面客户端'}</span>
    </div>
    <p className="connector-card-description">{wechatConnectorDescription}</p>
    {state.workspacePath ? <p className="connector-card-description" style={{ overflowWrap: 'anywhere' }} title={state.workspacePath}>工作区：{state.workspacePath}</p> : null}
    {workspaceFailure ? <p className="feedback-validation" role="alert">{workspaceFailure}</p> : null}
    <footer><span>{rebind ? '解绑后重新扫码' : conversationId ? '普通会话' : state.taskId ? '旧版微信会话' : ''}</span>
      <div className="connector-actions">
        {conversationId && onOpenConversation ? <button type="button" className="ent-btn ghost" onClick={() => onOpenConversation(conversationId)}><ArrowUpRight size={15} aria-hidden />打开会话</button> : null}
        {!state.sharedConversation && state.taskId && (state.status === 'online' || state.status === 'retrying') && typeof window.electronAPI?.configureWechatWorkspace === 'function' ? <>
          <button type="button" className="ent-btn ghost" disabled={busy} onClick={() => { void configureWorkspace(true) }}><FolderOpen size={15} aria-hidden />{state.workspacePath ? '更换工作区' : '授权工作区'}</button>
          {state.workspacePath ? <button type="button" className="ent-btn ghost" disabled={busy} onClick={() => { void configureWorkspace(false) }}><FolderLock size={15} aria-hidden />撤销工作区</button> : null}
        </> : null}
        {state.status === 'online' && state.taskId ? <WechatMediaButton key={state.taskId} taskId={state.taskId} /> : null}
        <button ref={action} type="button" className="ent-btn" disabled={!available || busy || (!disconnectable && state.status !== 'unbound')} onClick={() => {
          if (disconnectable) { setFailure(undefined); setUnlink(true) } else setBinding(true)
        }}>{disconnectable ? <Unplug size={15} aria-hidden /> : <Plug size={15} aria-hidden />}{disconnectable ? '解除绑定' : '绑定微信'}</button>
      </div>
    </footer>
    {binding ? <WechatConnectDialog onClose={() => setBinding(false)} onBound={state => {
      setBinding(false); refresh(state ?? { status: 'starting' }); setFirstMessage(true)
    }} restoreFocus={() => action.current?.focus()} /> : null}
    {firstMessage ? <Dialog.Root open onOpenChange={open => { if (!open) setFirstMessage(false) }}>
      <Dialog.Portal><Dialog.Overlay className="feedback-overlay" /><Dialog.Content className="feedback-dialog"
        onInteractOutside={event => event.preventDefault()} onCloseAutoFocus={event => { event.preventDefault(); action.current?.focus() }}>
        <CheckCircle2 size={24} aria-hidden />
        <div className="feedback-copy"><Dialog.Title className="feedback-title">微信绑定成功</Dialog.Title>
          <Dialog.Description className="feedback-description">首次连接后，请在手机微信的 ClawBot 聊天里先发一条消息（例如「你好」）。客户端收到后，就能向该聊天发送消息和附件，无需每次都先发。</Dialog.Description>
        </div>
        <div className="feedback-actions"><Dialog.Close asChild><button type="button" className="feedback-primary">确认</button></Dialog.Close></div>
      </Dialog.Content></Dialog.Portal>
    </Dialog.Root> : null}
    {unlink ? <Dialog.Root open onOpenChange={open => { if (!open && !busy) setUnlink(false) }}>
      <Dialog.Portal><Dialog.Overlay className="feedback-overlay" /><Dialog.Content className="feedback-dialog"
        onInteractOutside={event => event.preventDefault()} onCloseAutoFocus={event => { event.preventDefault(); action.current?.focus() }}>
        <Unplug size={24} aria-hidden />
        <div className="feedback-copy"><Dialog.Title className="feedback-title">解除微信绑定？</Dialog.Title>
          <Dialog.Description className="feedback-description">停止收发并清除本机凭证和待回复消息。已保存的桌面对话会保留。</Dialog.Description>
          {failure ? <p className="feedback-validation" role="alert">{failure}</p> : null}
        </div>
        <div className="feedback-actions"><Dialog.Close asChild><button type="button" disabled={busy}>取消</button></Dialog.Close>
          <button type="button" className="feedback-primary" disabled={busy} onClick={() => { void disconnect() }}>{busy ? '解绑中' : '解除绑定'}</button></div>
      </Dialog.Content></Dialog.Portal>
    </Dialog.Root> : null}
  </article>
}
