import { useCallback, useEffect, useRef, useState } from 'react'
import { Brush, FolderPlus, RotateCcw } from 'lucide-react'
import type { AttachmentStorageAction, AttachmentStorageState } from '../../shared/attachment-contracts'
import { responseError } from '../../shared/arrangement-feedback'

export const formatStorage = (bytes: number) => bytes >= 1024 ** 3 ? `${(bytes / 1024 ** 3).toFixed(2)} GB` : `${Math.ceil(bytes / 1024 ** 2)} MB`

export function AttachmentStorageSettings({ mode = 'all', onClean }: { mode?: 'all' | 'directory' | 'policy'; onClean?: () => void } = {}) {
  const [state, setState] = useState<AttachmentStorageState>()
  const [busy, setBusy] = useState(true)
  const [error, setError] = useState('')
  const [message, setMessage] = useState('')
  const request = useRef<symbol | null>(null)
  const change = useCallback(async (input: AttachmentStorageAction) => {
    const id = request.current = Symbol()
    setBusy(true); setError(''); setMessage('')
    try {
      const result = await window.electronAPI.attachmentStorage(input)
      if (id !== request.current) return
      if (!result.success) throw responseError(result, 'settings')
      if (result.data) {
        setState(result.data)
        if (input.action === 'clean') {
          setMessage(result.data.freedBytes ? `已释放 ${formatStorage(result.data.freedBytes)}` : '没有可安全清理的副本。')
          onClean?.()
        }
      }
    } catch (cause) {
      if (id === request.current) setError(cause instanceof Error ? cause.message : '无法读取附件存储设置。')
    } finally { if (id === request.current) setBusy(false) }
  }, [onClean])
  useEffect(() => { void change({ action: 'get' }); return () => { request.current = null } }, [change])
  const configure = (options: Partial<Pick<AttachmentStorageState, 'automatic' | 'limitGB' | 'days'>>) => {
    if (state) void change({ action: 'configure', options: { automatic: state.automatic, days: state.days, limitGB: state.limitGB, ...options } })
  }
  return <section className="ent-default-workspace-settings ent-result-archive-settings" aria-label={mode === 'directory' ? '附件副本位置' : '附件副本存储管理'} aria-busy={busy}>
    <div className="ent-default-workspace-heading">
      <div><strong>{mode === 'directory' ? '附件副本位置' : '附件副本管理'}</strong><span>{state ? mode === 'directory' ? state.custom ? '自定义位置' : '系统默认位置' : `已用 ${formatStorage(state.usedBytes)} / ${state.limitGB} GB` : busy ? '正在读取…' : '存储信息暂不可用'}</span></div>
      <div className="ent-default-workspace-actions ent-result-archive-actions">
        {mode !== 'directory' && <button type="button" className="ent-btn" disabled={busy || !state} onClick={() => void change({ action: 'clean' })}><Brush size={15} />清理可恢复副本</button>}
        {mode !== 'policy' && <button type="button" className="ent-btn" disabled={busy || !state} onClick={() => void change({ action: 'choose' })}><FolderPlus size={15} />选择文件夹</button>}
        {mode !== 'policy' && state?.custom && <button type="button" className="ent-btn" disabled={busy} onClick={() => void change({ action: 'use-default' })}><RotateCcw size={15} />恢复默认</button>}
      </div>
    </div>
    {state && mode !== 'policy' && <small className="ent-default-workspace-path" title={state.path}>新增副本位置：{state.path}</small>}
    {state && mode !== 'directory' && <>
      {!!state.legacyBytes && <small>其中旧版任务附件和导入文件占用 {formatStorage(state.legacyBytes)}，保留在原位置，不自动清理。</small>}
      <div className="ent-attachment-storage-options">
        <label>容量上限 <select disabled={busy} value={state.limitGB} onChange={e => configure({ limitGB: Number(e.target.value) })}>
          {[2, 5, 10, 20, 50, 100].map(n => <option value={n} key={n}>{n} GB</option>)}
        </select></label>
        <div className="ent-storage-retention"><label><input type="checkbox" aria-label="自动清理" checked={state.automatic} disabled={busy} onChange={e => configure({ automatic: e.target.checked })} />自动清理超过</label>
        <select aria-label="附件未访问天数" disabled={busy || !state.automatic} value={state.days} onChange={e => configure({ days: Number(e.target.value) })}>
          {[7, 15, 30, 60, 90].map(n => <option value={n} key={n}>{n} 天</option>)}
        </select>未访问的附件副本</div>
      </div>
      <small>从上次访问起计算。{state.automatic && '空间不足时可能提前清理。'}只清理可恢复的副本，不删除原文件、永久保留或正在使用的副本。</small>
      {state.usedBytes >= state.limitGB * 1024 ** 3 * 0.8 && <p role="status" className="ent-profile-error">附件空间已使用 80% 以上，请清理副本或调高容量上限。</p>}
    </>}
    {message && <small role="status">{message}</small>}
    {error && <div role="alert" className="ent-profile-error">{error} <button type="button" className="ent-btn" disabled={busy} onClick={() => void change({ action: 'get' })}><RotateCcw size={15} />重试</button></div>}
  </section>
}
