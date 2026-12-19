import { FileKey, MessageSquareShare, RefreshCw, ShieldCheck, X } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import type { WindowsWechatShareProgress, WindowsWechatShareStatus } from '../../shared/windows-wechat-share-contracts'
import { useFeedback } from '../feedback/FeedbackProvider'
import { useOperationFeedback } from '../feedback/use-operation-feedback'
import '../../styles/windows-wechat-share-settings.css'

function statusLabel({ status, installed }: WindowsWechatShareStatus): string {
  if (status === 'external' && !installed) return '由正式版管理'
  return { enabled: '已启用', disabled: '未启用', unavailable: '当前版本未包含', external: '本机已安装', repair: '需要修复', update: '有可用更新', busy: '处理中', error: '需要重试', untrusted: '需要确认证书', conflict: '存在注册冲突' }[status]
}

const progressLabels = {
  checking: '正在检查微信分享组件', signing: '正在生成临时签名', 'checking-trust': '正在检查证书信任状态',
  installing: '正在安装微信分享组件', registering: '正在注册微信分享入口', disabling: '正在关闭微信分享入口',
  'opening-certificate': '正在打开签名证书', canceling: '正在取消启用', downloading: '正在下载签名工具',
} satisfies Record<WindowsWechatShareProgress['phase'], string>

const downloadSize = (bytes: number) => (bytes / 1_000_000).toFixed(1)

export function WindowsWechatShareSettings() {
  const feedback = useFeedback()
  const { capture } = useOperationFeedback()
  const confirmation = useRef<AbortController | null>(null)
  const [state, setState] = useState<WindowsWechatShareStatus | null>(null)
  const [operation, setOperation] = useState<'loading' | 'enabling' | 'disabling' | 'certificate' | 'canceling' | null>('loading')
  const [activeProgress, setActiveProgress] = useState<WindowsWechatShareProgress>()
  const [error, setError] = useState<string | null>(null)
  const load = useCallback(async () => {
    const scope = capture()
    setOperation('loading')
    setError(null)
    try {
      const result = await window.electronAPI?.getWindowsWechatShareStatus?.()
      if (!scope.isCurrent()) return
      if (result?.success && result.data) setState(result.data)
      else setError(result?.error?.message || '无法读取微信分享入口状态，请重试。')
    } catch {
      if (scope.isCurrent()) setError('无法读取微信分享入口状态，请重试。')
    } finally {
      if (scope.isCurrent()) setOperation(null)
    }
  }, [capture])
  useEffect(() => {
    void load()
    return () => confirmation.current?.abort()
  }, [load])
  const wasBusyOnRead = state?.status === 'busy'
  useEffect(() => {
    if (operation === 'loading' || (!operation && !wasBusyOnRead)) return
    const scope = capture()
    let disposed = false
    let timer: number | undefined
    const schedule = () => { timer = window.setTimeout(() => { void poll() }, 500) }
    const poll = async () => {
      try {
        const result = await window.electronAPI?.getWindowsWechatShareStatus?.()
        if (disposed || !scope.isCurrent()) return
        if (result?.success && result.data) {
          if (operation) {
            if (result.data.status === 'busy') setActiveProgress(result.data.progress)
          } else {
            setState(result.data)
          }
          if (!operation && result.data.status !== 'busy') return
        }
      } catch { /* the operation response remains authoritative */ }
      if (!disposed && scope.isCurrent()) schedule()
    }
    schedule()
    return () => { disposed = true; window.clearTimeout(timer) }
  }, [capture, operation, wasBusyOnRead])
  const change = async (enabled: boolean) => {
    if (operation || wasBusyOnRead || confirmation.current) return
    const scope = capture()
    const preparing = enabled && state?.localSigning && state.status !== 'untrusted'
    if (enabled && !(state?.localSigning && state.status === 'untrusted')) {
      const pending = new AbortController()
      confirmation.current = pending
      const accepted = await feedback.ask({
        key: 'enable-windows-wechat-share',
        title: state?.status === 'update' ? '更新微信分享' : '启用微信分享',
        message: preparing
          ? '将下载约 46 MB 的签名工具，为此设备生成有效期 14 天的临时签名。安装前需要管理员确认 Windows 对证书的信任。取消不影响宇彤枢云的其他功能。'
          : '继续后，Windows 将尝试安装分享组件并注册分享入口。未能安装不影响宇彤枢云的其他功能。',
        actionLabel: preparing ? '生成临时签名' : '安装分享组件',
        signal: pending.signal,
      })
      confirmation.current = null
      if (!accepted || !scope.isCurrent()) return
    }
    setActiveProgress({ phase: enabled ? 'checking' : 'disabling' })
    setOperation(enabled ? 'enabling' : 'disabling')
    setError(null)
    try {
      const result = enabled ? await window.electronAPI.enableWindowsWechatShare(state?.localSigning === true && state.status === 'untrusted') : await window.electronAPI.disableWindowsWechatShare()
      if (!scope.isCurrent()) return
      if (result.success && result.data) setState(result.data)
      else setError(result.error?.message || '微信分享入口操作失败，请重试。')
    } catch {
      if (scope.isCurrent()) setError('微信分享入口操作失败，请重试。')
    } finally {
      if (scope.isCurrent()) setOperation(null)
    }
  }
  const busy = operation !== null || wasBusyOnRead
  const progress = operation ? activeProgress : wasBusyOnRead ? state.progress : undefined
  const download = progress?.phase === 'downloading' ? progress : undefined
  const awaitingTrust = state?.status === 'untrusted' && state.localSigning
  const cancelSigning = async () => {
    if (busy || confirmation.current || !awaitingTrust) return
    const scope = capture()
    setError(null)
    setActiveProgress({ phase: 'canceling' })
    setOperation('canceling')
    try {
      const result = await window.electronAPI.cancelWindowsWechatShareSigning()
      if (!scope.isCurrent()) return
      if (result.success && result.data) setState(result.data)
      else setError(result.error?.message || '无法取消签名，请重试。')
    } catch {
      if (scope.isCurrent()) setError('无法取消签名，请重试。')
    } finally {
      if (scope.isCurrent()) setOperation(null)
    }
  }
  const openCertificate = async () => {
    if (busy || confirmation.current || state?.status !== 'untrusted' || !state.certificateAvailable) return
    const scope = capture()
    setError(null)
    setActiveProgress({ phase: 'opening-certificate' })
    setOperation('certificate')
    try {
      const result = await window.electronAPI.openWindowsWechatShareCertificate()
      if (scope.isCurrent() && (!result.success || !result.data)) setError('无法打开分享组件签名证书，请重试。')
    } catch {
      if (scope.isCurrent()) setError('无法打开分享组件签名证书，请重试。')
    } finally {
      if (scope.isCurrent()) setOperation(null)
    }
  }
  return <section className="windows-wechat-share-settings" aria-label="微信分享入口设置">
    <div className="windows-wechat-share-heading"><MessageSquareShare size={19} aria-hidden /><strong>微信分享组件</strong></div>
    <div className="windows-wechat-share-status" role="status">
      {busy ? <RefreshCw size={14} className="ent-spin" aria-hidden /> : <span className={`windows-wechat-share-dot ${state?.status ?? 'error'}`} aria-hidden />}
      {operation === 'loading' ? '正在读取状态' : download?.retrying ? '正在重试下载签名工具' : progress ? progressLabels[progress.phase] : busy ? '处理中' : state ? statusLabel(state) : '状态未知'}
      {!busy && state?.packageVersion ? ` · ${state.packageVersion}` : ''}
    </div>
    {download && operation !== 'loading' && <div className="windows-wechat-share-progress">
      <div><span>{downloadSize(download.receivedBytes)} / {downloadSize(download.totalBytes)} MB</span><span>{Math.floor(download.receivedBytes / download.totalBytes * 100)}%</span></div>
      <progress max={download.totalBytes} value={download.receivedBytes} aria-label="签名工具下载进度" />
    </div>}
    {(error || (!busy && state?.message)) && <p className="windows-wechat-share-message" aria-live="polite">{error || state?.message}</p>}
    {awaitingTrust && operation !== 'enabling' && <div className="windows-wechat-share-guide">
      <ol aria-label="证书导入步骤">
        <li>打开签名证书后，在 Windows 窗口点<strong>「安装证书」</strong>。</li>
        <li>在向导第一页选<strong>「本地计算机」</strong>，不要选「当前用户」。如有管理员提示，请确认。</li>
        <li>选<strong>「将所有的证书都放入下列存储」</strong>，点「浏览」，选择<strong>「受信任的人」</strong>，然后完成导入。</li>
      </ol>
      <p>导入成功后，回到这里点<strong>「已信任，安装组件」</strong>。取消启用不影响宇彤枢云，也不会移除已导入的证书。</p>
    </div>}
    <div className="windows-wechat-share-actions">
      {state?.status === 'untrusted' && state.certificateAvailable && <button type="button" className={awaitingTrust ? 'ent-btn primary' : 'ent-btn'} disabled={busy} onClick={() => { void openCertificate() }}><FileKey size={15} aria-hidden />打开签名证书</button>}
      {state?.status !== 'enabled' && state?.status !== 'external' && <button type="button" className="ent-btn" disabled={busy || !state || ['unavailable', 'busy', 'conflict'].includes(state.status)} onClick={() => { void change(true) }}><ShieldCheck size={15} aria-hidden />{operation === 'enabling' ? '处理中…' : awaitingTrust ? '已信任，安装组件' : state?.status === 'update' ? '更新微信分享' : '启用微信分享'}</button>}
      {awaitingTrust && <button type="button" className="ent-btn" disabled={busy} onClick={() => { void cancelSigning() }}><X size={15} aria-hidden />取消启用</button>}
      {state?.installed && state.status !== 'external' && !awaitingTrust && <button type="button" className="ent-btn" disabled={busy} onClick={() => { void change(false) }}><X size={15} aria-hidden />{operation === 'disabling' ? '正在关闭…' : '关闭入口'}</button>}
      <button type="button" className="ent-settings-icon" disabled={busy} onClick={() => { void load() }} aria-label="刷新微信分享入口状态" title="刷新状态"><RefreshCw size={15} aria-hidden /></button>
    </div>
  </section>
}
