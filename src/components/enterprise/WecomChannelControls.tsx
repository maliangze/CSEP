import * as Dialog from '@radix-ui/react-dialog'
import { CheckCircle2, ChevronDown, CircleAlert, LoaderCircle, MessageCircle, Settings2, Pause, Play, Send, ShieldCheck, Users, X, Zap } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import type { ModelCatalogEntry } from '../../shared/model-catalog-contracts'
import type { WecomChannelAction, WecomChannelState } from '../../shared/wecom-channel'

const labels: Record<WecomChannelState['status'], string> = {
  offline: '离线', 'needs-credentials': '待补录 Secret', paused: '已暂停', connecting: '连接中',
  online: '在线', retrying: '重连中', conflict: '连接被占用', error: '连接失败',
}

function ConnectionStatus({ status }: { status: WecomChannelState['status'] }): React.JSX.Element {
  const pending = status === 'connecting' || status === 'retrying'
  const warning = status === 'conflict' || status === 'error' || status === 'needs-credentials'
  const Icon = status === 'online' ? CheckCircle2 : pending ? LoaderCircle : warning ? CircleAlert : Pause
  return <span className={`wecom-status${status === 'online' ? ' is-online' : warning ? ' is-warning' : ''}`} role="status">
    <Icon size={14} className={pending ? 'spin' : undefined} aria-hidden />{labels[status]}
  </span>
}

const formatTime = (value?: number) => value ? new Date(value).toLocaleString(undefined, { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '暂无记录'

export function WecomChannelControls({ state, refresh, onOpenConversation }: {
  state: WecomChannelState; refresh(): Promise<void>; onOpenConversation?: (id: string) => void
}): React.JSX.Element {
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()
  const [secret, setSecret] = useState('')
  const [models, setModels] = useState<ModelCatalogEntry[]>([])
  const [modelId, setModelId] = useState('')
  const [modelsLoading, setModelsLoading] = useState(false)
  const [modelError, setModelError] = useState<string>()
  const [pairingOptionsOpen, setPairingOptionsOpen] = useState(false)
  const [advancedOpen, setAdvancedOpen] = useState(false)
  const [recipient, setRecipient] = useState('')
  const [content, setContent] = useState('')
  const [sendReview, setSendReview] = useState<{ chatId: string; content: string }>()
  const [sent, setSent] = useState(false)
  const manage = useRef<HTMLButtonElement>(null)
  const messageInput = useRef<HTMLTextAreaElement>(null)
  const sendConfirmation = useRef<HTMLParagraphElement>(null)
  const mounted = useRef(true)
  const acting = useRef(false)
  useEffect(() => { mounted.current = true; return () => { mounted.current = false } }, [])
  useEffect(() => {
    if (!open) return
    let current = true
    void window.electronAPI.getEnabledModels('general').then(result => {
      if (!current) return
      const available = result.success ? result.data : undefined
      if (available) {
        setModels(available)
        setModelId(previous => available.some(model => model.modelId === previous) ? previous : available[0]?.modelId ?? '')
      } else setModelError(result.error?.message || '无法获取可用模型')
    }).catch(() => { if (current) setModelError('无法获取可用模型') }).finally(() => { if (current) setModelsLoading(false) })
    return () => { current = false }
  }, [open])
  const act = async (input: WecomChannelAction) => {
    if (acting.current) return
    acting.current = true
    setBusy(true); setError(undefined)
    try {
      const result = await window.electronAPI.configureWecomChannel(input)
      if (!result.success) throw new Error(result.error?.message || '操作未完成')
      if (input.action === 'credentials') { setSecret(''); setAdvancedOpen(false) }
      if (input.action === 'pair' || input.action === 'confirm') setPairingOptionsOpen(false)
      if (input.action === 'send') { setSent(true); setContent('') }
      await refresh()
    } catch (cause) { if (mounted.current) setError(cause instanceof Error ? cause.message : '操作未完成') }
    finally { acting.current = false; if (mounted.current) setBusy(false) }
  }
  const online = state.status === 'online'
  const receiving = online || state.status === 'connecting' || state.status === 'retrying'
  const needsCredentials = state.status === 'needs-credentials'
  const challenge = state.challenge
  const pairingModel = models.find(model => model.modelId === challenge?.modelId)
  const canPair = !busy && online && !modelsLoading && models.some(model => model.modelId === modelId)
  const pairLabel = challenge ? challenge.awaitingConfirmation ? '等待确认' : '等待口令' : state.paired ? '已配对' : '未配对'
  const groupCount = state.groups?.filter(group => group.enabled).length ?? 0
  const destinations = [
    ...(state.personalChatId ? [{ id: state.personalChatId, label: '已配对单聊' }] : []),
    ...(state.groups ?? []).filter(group => group.enabled).map(group => ({ id: group.id, label: `群聊 · ${group.id}` })),
  ]
  const destination = destinations.find(item => item.id === recipient) ?? destinations[0]
  const reviewDestination = destinations.find(item => item.id === sendReview?.chatId)
  const canReview = Boolean(sendReview && reviewDestination)
  useEffect(() => {
    if (canReview) sendConfirmation.current?.focus()
  }, [canReview])
  const credentialsForm = <div className="wecom-secret">
    <label className="wecom-field">机器人 Secret
      <input type="password" autoComplete="off" placeholder="输入同一机器人的 Secret" value={secret} disabled={busy} onChange={event => setSecret(event.target.value)} />
    </label>
    <button type="button" className="ent-btn" disabled={busy || !secret.trim()} onClick={() => void act({ action: 'credentials', secret: secret.trim() })}>验证并保存</button>
  </div>
  return <div className="wecom-channel-summary">
      <div className="wecom-summary-status"><span>机器人</span><ConnectionStatus status={state.status} /><span className="wecom-summary-pair">{pairLabel} · {groupCount} 个群聊</span></div>
      {state.lastReceivedAt || state.lastRepliedAt ? <p className="wecom-summary-time">最近接收 {formatTime(state.lastReceivedAt)} · 最近回复 {formatTime(state.lastRepliedAt)}</p> : null}
      <div className="wecom-actions">
        <button ref={manage} type="button" className="ent-btn" onClick={() => { setModels([]); setModelsLoading(true); setModelError(undefined); setError(undefined); setOpen(true) }}><Settings2 size={15} aria-hidden />{state.paired ? '会话管理' : '配置会话'}</button>
        {state.taskId && onOpenConversation ? <button type="button" className="ent-btn ghost" onClick={() => onOpenConversation(state.taskId!)}><MessageCircle size={15} />打开会话</button> : null}
        <button type="button" className="ent-btn ghost" disabled={busy || state.frozen || state.status === 'needs-credentials'} onClick={() => void act({ action: 'receive', enabled: !receiving })}>
          {receiving ? <><Pause size={15} aria-hidden />暂停接收</> : <><Play size={15} aria-hidden />恢复接收</>}
        </button>
      </div>
      {!open && error ? <p className="wecom-error" role="alert">{error}</p> : null}
    <Dialog.Root open={open} onOpenChange={value => { if (!busy) { setOpen(value); if (!value) { setSecret(''); setAdvancedOpen(false); setPairingOptionsOpen(false); setSendReview(undefined); setSent(false) } } }}>
      <Dialog.Portal>
        <Dialog.Overlay className="feedback-overlay" />
        <Dialog.Content className="feedback-dialog wecom-channel-dialog" aria-busy={busy} onInteractOutside={event => event.preventDefault()} onCloseAutoFocus={event => { event.preventDefault(); manage.current?.focus() }}>
          <header className="wecom-dialog-header">
            <span className="wecom-dialog-icon"><MessageCircle size={22} aria-hidden /></span>
            <div className="wecom-dialog-heading"><Dialog.Title className="feedback-title">企业微信会话管理</Dialog.Title><Dialog.Description className="feedback-description">管理机器人的消息收发和会话权限</Dialog.Description></div>
            <Dialog.Close asChild><button type="button" className="feedback-corner-close" disabled={busy} aria-label="关闭" title="关闭"><X size={18} aria-hidden /></button></Dialog.Close>
          </header>
          <div className="wecom-dialog-body">
            <section className="wecom-section" aria-label="连接状态">
              <div className="wecom-section-heading"><h3>机器人连接</h3><ConnectionStatus status={state.status} /></div>
              {needsCredentials ? credentialsForm : <>
              <dl className="wecom-connection-facts"><div><dt>最近接收</dt><dd>{formatTime(state.lastReceivedAt)}</dd></div><div><dt>最近回复</dt><dd>{formatTime(state.lastRepliedAt)}</dd></div></dl>
              <div className="wecom-actions"><button type="button" className="ent-btn" disabled={busy || !online} onClick={() => void act({ action: 'test' })}><Zap size={15} aria-hidden />测试收发</button>
                <button type="button" className="ent-btn ghost" disabled={busy || state.frozen} onClick={() => void act({ action: 'receive', enabled: !receiving })}>{receiving ? <Pause size={15} aria-hidden /> : <Play size={15} aria-hidden />}{receiving ? '暂停接收' : '恢复接收'}</button>
              </div>
              </>}
              {state.test ? <div className="wecom-callout" role="status"><strong>{({ waiting: '请将测试口令发到机器人单聊', received: '已收到测试消息', replied: '回复已确认', failed: '回复失败' })[state.test.state]}</strong><code>{state.test.text}</code></div> : null}
            </section>
            <section className="wecom-section" aria-label="个人会话">
              <div className="wecom-section-heading"><h3>个人会话</h3><span className={`wecom-status${challenge ? ' is-warning' : state.paired ? ' is-online' : ''}`}>{state.paired && !challenge ? <CheckCircle2 size={14} aria-hidden /> : <MessageCircle size={14} aria-hidden />}{pairLabel}</span></div>
              {state.personalChatId ? <p className="wecom-muted wecom-wrap">已配对账号：{state.personalChatId}</p> : null}
              {(!challenge || pairingOptionsOpen) ? <>
              <label className="wecom-field">配对时使用的回复模型
                <select value={modelId} disabled={busy || modelsLoading || !models.length} onChange={event => setModelId(event.target.value)}>
                  {!models.length ? <option value="">{modelsLoading ? '正在加载模型…' : modelError ? '加载失败' : '暂无可用模型'}</option> : null}
                  {models.map(model => <option value={model.modelId} key={model.modelId}>{model.displayName}</option>)}
                </select>
              </label>
              {modelError ? <p className="wecom-error" role="alert">{modelError}</p> : null}
              </> : null}
              {challenge ? <div className="wecom-callout">
                {challenge.awaitingConfirmation ? <p className="wecom-wrap" role="status">待确认账号：{challenge.sender}</p>
                  : <div role="status"><strong>在企微机器人单聊中发送以下口令</strong><code className="wecom-pair-code">{challenge.text}</code></div>}
                {challenge.modelId ? <p className="wecom-muted wecom-wrap">回复模型：{pairingModel?.displayName ?? challenge.modelId}</p> : null}
                {challenge.awaitingConfirmation ? <button type="button" className="ent-btn primary" disabled={busy || !online} onClick={() => void act({ action: 'confirm', challenge: challenge.id })}>确认授权此账号</button> : null}
              </div> : null}
              <div className="wecom-actions">
                {!challenge ? <button type="button" className="ent-btn primary" disabled={!canPair} onClick={() => void act({ action: 'pair', modelId })}>{state.paired ? '重新配对' : '配对个人会话'}</button> : <>
                  <button type="button" className="ent-btn ghost" disabled={busy} aria-expanded={pairingOptionsOpen} onClick={() => { if (!pairingOptionsOpen && pairingModel) setModelId(pairingModel.modelId); setPairingOptionsOpen(value => !value) }}>{pairingOptionsOpen ? '收起模型设置' : '更换回复模型'}<ChevronDown size={14} aria-hidden /></button>
                  {pairingOptionsOpen ? <button type="button" className="ent-btn" disabled={!canPair} onClick={() => void act({ action: 'pair', modelId })}>重新生成口令</button> : null}
                </>}
                {state.paired ? <button type="button" className="ent-btn ghost" disabled={busy} onClick={() => void act({ action: 'unpair' })}>解除配对</button> : null}
              </div>
            </section>
            <details className="wecom-section wecom-disclosure">
              <summary><Users size={17} aria-hidden /><span>群聊授权</span><span className="wecom-muted wecom-disclosure-count">{groupCount} 个已启用</span><ChevronDown size={16} aria-hidden /></summary>
              {state.groups?.length ? <ul className="wecom-groups">{state.groups.map(group => <li key={group.id}><label className="wecom-checkbox"><input type="checkbox" checked={group.enabled} disabled={busy || !online} onChange={event => void act({ action: 'group', chatId: group.id, enabled: event.target.checked })} /><span className="wecom-wrap">{group.id}</span></label></li>)}</ul> : <p className="wecom-muted">暂无已登记群聊。</p>}
            </details>
            <details className="wecom-section wecom-disclosure">
              <summary><Send size={17} aria-hidden /><span>主动发送消息</span><ChevronDown size={16} aria-hidden /></summary>
              {destinations.length ? <fieldset className="wecom-send-form" disabled={busy || !online}>
                <label className="wecom-field">收件会话<select value={destination?.id ?? ''} onChange={event => { setRecipient(event.target.value); setSendReview(undefined); setSent(false) }}>{destinations.map(item => <option key={item.id} value={item.id}>{item.label}</option>)}</select></label>
                <label className="wecom-field">消息内容<textarea ref={messageInput} rows={3} maxLength={4000} value={content} onChange={event => { setContent(event.target.value); setSendReview(undefined); setSent(false) }} placeholder="输入发送内容" /></label>
                {sendReview && reviewDestination ? <div className="wecom-callout"><p ref={sendConfirmation} className="wecom-wrap wecom-review-heading" tabIndex={-1}>确认发送至：{reviewDestination.label}</p><p className="wecom-message-review">{sendReview.content}</p><div className="wecom-actions"><button type="button" className="ent-btn primary" onClick={() => { setSendReview(undefined); void act({ action: 'send', ...sendReview }) }}><Send size={15} aria-hidden />确认发送</button><button type="button" className="ent-btn ghost" onClick={() => { setSendReview(undefined); messageInput.current?.focus() }}>返回编辑</button></div></div> : <div className="wecom-actions"><button type="button" className="ent-btn" disabled={!destination || !content.trim() || sent} onClick={() => destination && setSendReview({ chatId: destination.id, content: content.trim() })}><Send size={15} aria-hidden />检查并发送</button></div>}
                {sent ? <p className="wecom-success" role="status">企微已确认提交。</p> : null}
              </fieldset> : <p className="wecom-muted">配对个人会话或启用群聊后可发送。</p>}
            </details>
            <section className="wecom-section" aria-label="连接设置">
              <div className="wecom-section-heading"><h3><ShieldCheck size={17} aria-hidden />连接设置</h3></div>
              <label className="wecom-checkbox wecom-freeze"><input type="checkbox" checked={state.frozen ?? false} disabled={busy} onChange={event => void act({ action: 'freeze', enabled: event.target.checked })} /><span>停止全部企微收发<small>同时阻止机器人、业务消息与邮件发送。</small></span></label>
              {!needsCredentials ? <div>
                <button type="button" className="ent-btn ghost wecom-advanced-toggle" disabled={busy} aria-expanded={advancedOpen} onClick={() => { setAdvancedOpen(value => !value); setSecret('') }}>高级设置<ChevronDown size={14} aria-hidden /></button>
                {advancedOpen ? credentialsForm : null}
              </div> : null}
            </section>
          </div>
          <footer className="wecom-dialog-footer">
            {error ? <p className="wecom-error" role="alert">{error}</p> : busy ? <span className="wecom-muted wecom-progress" role="status"><LoaderCircle size={15} className="spin" aria-hidden />处理中…</span> : null}
            <div className="feedback-actions"><Dialog.Close asChild><button type="button" disabled={busy}>完成</button></Dialog.Close></div>
          </footer>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  </div>
}
