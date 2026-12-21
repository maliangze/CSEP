import { useCallback, useEffect, useRef, useState } from 'react'
import { Brush, Files, FolderOpen, FolderPlus, RefreshCw, RotateCcw } from 'lucide-react'
import { storageKinds, storageLabels, type FileStorageCommand, type FileStorageState } from '../../shared/file-storage'
import { responseError } from '../../shared/arrangement-feedback'
import { useFeedback } from '../feedback/FeedbackProvider'
import { AttachmentStorageSettings, formatStorage } from './AttachmentStorageSettings'
import { DefaultWorkspaceSettings } from './DefaultWorkspaceSettings'
import { ResultArchiveSettings } from './ResultArchiveSettings'
import { LocalMediaTempSettings } from './LocalMediaTempSettings'

export function FileStorageSettings() {
  const feedback = useFeedback()
  const [state, setState] = useState<FileStorageState>()
  const [keep, setKeep] = useState(true)
  const [busy, setBusy] = useState(true)
  const [error, setError] = useState('')
  const [policyRevision, setPolicyRevision] = useState(0)
  const request = useRef<symbol | null>(null)
  const run = useCallback(async (input: FileStorageCommand) => {
    const id = request.current = Symbol()
    setBusy(true); setError('')
    try {
      const result = await window.electronAPI.fileStorage(input)
      if (request.current !== id) return
      if (!result.success) throw responseError(result, 'settings')
      if (!result.data) return
      const next = result.data
      setState(previous => next.usage ? next : { ...next, usage: previous?.usage, incompleteUsage: previous?.incompleteUsage })
      if (next.preview) setKeep(true)
      if (input.action === 'prepare-downgrade' || input.action === 'migrate') {
        setState(next)
        setPolicyRevision(value => value + 1)
      }
      if (next.paths && ['apply', 'reset', 'customize', 'follow'].includes(input.action)) {
        window.dispatchEvent(new CustomEvent('default-workspace-directory-changed', { detail: next.paths.workspace }))
        setState(next)
      }
    } catch (cause) {
      if (request.current === id) setError(cause instanceof Error ? cause.message : '暂时无法读取存储设置。')
    } finally { if (request.current === id) setBusy(false) }
  }, [])
  useEffect(() => { void run({ action: 'get' }); return () => { request.current = null } }, [run])
  const invalidate = useCallback(() => setState(old => old && { ...old, usage: undefined, incompleteUsage: undefined }), [])
  const confirm = async (action: 'reset' | 'migrate' | 'clean-temp' | 'prepare-downgrade') => {
    const [message, actionLabel] = {
      reset: ['所有分类将改用统一位置。已有文件保留在原处。', '全部恢复统一位置'],
      migrate: ['将可迁移的附件副本复制到当前附件位置，校验通过后删除旧副本。原文件、工作空间和生成文件不移动。', '迁移附件副本'],
      'clean-temp': ['仅清理以前运行遗留的音视频临时文件，不删除生成文件。', '清理临时文件'],
      'prepare-downgrade': ['仅在回退旧版前使用。将在旧版任务目录额外保存已发送的附件，占用副本额度，不覆盖已有文件。不包含未发送的草稿。', '准备旧版附件'],
    }[action]
    const current = request.current
    if (await feedback.confirm({ key: `storage-${action}`, message, actionLabel, busyLabel: '正在处理…' }) && current === request.current) await run({ action })
  }
  const preview = state?.preview, usage = state?.usage
  const incomplete = state?.incompleteUsage
  const total = usage && !incomplete?.workspace && !incomplete?.archive && storageKinds.every(k => usage[k] !== null)
    ? storageKinds.reduce((n, k) => n + (usage[k] ?? 0), 0) : undefined
  return <div className="ent-storage">
    <section className="ent-default-workspace-settings" aria-busy={busy}>
      <div className="ent-default-workspace-heading">
        <div><strong>文件存储位置</strong><span>{state ? state.root ?? '沿用原有目录设置' : busy ? '正在读取…' : '暂不可用'}</span></div>
        <div className="ent-account-actions">
          {state?.root && <button className="ent-btn" type="button" disabled={busy || !!preview} onClick={() => void run({ action: 'open' })}><FolderOpen size={15}/>打开文件夹</button>}
          <button className="ent-btn" type="button" disabled={!state || busy || !!preview} onClick={() => void run({ action: 'choose' })}><FolderPlus size={15}/>{state?.root ? '更改位置' : '设置统一位置'}</button>
        </div>
      </div>
      {preview ? <div className="ent-storage-preview">
        <strong>确认新的存储位置</strong><span>{preview.root}（可用 {formatStorage(preview.free)}）</span>
        {state.custom.length > 0 && <label><input type="checkbox" disabled={busy} checked={keep} onChange={e => setKeep(e.target.checked)}/> 保留自定义位置：{state.custom.map(k => storageLabels[k]).join('、')}</label>}
        {keep && !!preview.unavailable?.length && <div role="alert" className="ent-profile-error">{preview.unavailable.map(k => storageLabels[k]).join('、')}的原位置不可用。请恢复连接，或取消勾选「保留自定义位置」以全部改用统一位置。</div>}
        <div>更改存储位置仅影响新保存的文件，历史文件仍可从原位置访问。系统不会自动移动或删除历史文件，<strong>请勿直接删除原目录。</strong></div>
        <small>附件副本可在高级设置中单独迁移。</small>
        <div className="ent-account-actions"><button className="ent-btn" type="button" disabled={busy} onClick={() => void run({ action: 'get' })}>取消</button>
          <button className="ent-btn primary" type="button" disabled={busy} onClick={() => void run({ action: 'apply', token: preview.token, keepCustom: keep })}>确认更改</button></div>
      </div> : <small>{state?.root ? state.custom.length ? `${state.custom.length} 项使用自定义位置` : '所有分类均使用统一位置' : '工作空间、生成文件、附件副本和临时文件可统一分类保存。'}</small>}
      {error && <div role="alert" className="ent-profile-error">{error} <button type="button" className="ent-btn" disabled={busy} onClick={() => void run({ action: 'get' })}>重新读取</button></div>}
      {state?.message && <small role="status">{state.message}</small>}
    </section>
    <section className="ent-default-workspace-settings ent-result-archive-settings">
      <div className="ent-default-workspace-heading"><div><strong>存储空间{total !== undefined && ` · ${formatStorage(total)}`}</strong><span>仅统计当前账号可识别的受管文件</span></div>
        <div className="ent-account-actions"><button type="button" className="ent-btn" disabled={!state || busy || !!preview} onClick={() => void run({ action: 'usage' })}><RefreshCw size={15}/>{usage ? '刷新统计' : '统计占用'}</button>
          {usage && !!usage.temp && <button type="button" className="ent-btn" disabled={busy || !!preview} onClick={() => void confirm('clean-temp')}><Brush size={15}/>清理临时文件</button>}</div>
      </div>
      {usage && <dl className="ent-storage-usage">{storageKinds.map(k => {
        const skipped = k === 'workspace' || k === 'archive' ? incomplete?.[k] : 0
        return <div key={k}><dt>{storageLabels[k]}</dt><dd>{usage[k] === null
          ? '暂不可用' : skipped ? `已统计 ${formatStorage(usage[k])}` : formatStorage(usage[k])}</dd>
          {!!skipped && <small>{skipped} 项工作未完整统计</small>}</div>
      })}</dl>}
    </section>
    <AttachmentStorageSettings key={policyRevision} mode="policy" onClean={invalidate}/>
    {state && !preview && <details className="ent-storage-advanced"><summary>高级设置</summary>
      {state.paths ? <>
        {storageKinds.map(kind => <div className="ent-settings-row" key={kind}>
          <div className="ent-settings-label"><strong>{storageLabels[kind]}</strong><span title={state.paths?.[kind]}>{state.custom.includes(kind) ? state.paths?.[kind] : '跟随统一存储位置'}</span></div>
          <div className="ent-account-actions">
            <button type="button" className="ent-btn" disabled={busy} onClick={() => void run({ action: 'customize', kind })}><FolderPlus size={15}/>自定义</button>
            {state.custom.includes(kind) && <button type="button" className="ent-btn" disabled={busy} onClick={() => void run({ action: 'follow', kind })}><RotateCcw size={15}/>跟随统一位置</button>}
          </div>
        </div>)}
        <div className="ent-account-actions">
          <button type="button" className="ent-btn" disabled={busy} onClick={() => void confirm('migrate')}>迁移附件副本</button>
          {!!state.custom.length && <button type="button" className="ent-btn" disabled={busy} onClick={() => void confirm('reset')}>全部恢复统一位置</button>}
        </div>
      </> : <><DefaultWorkspaceSettings/><ResultArchiveSettings/><AttachmentStorageSettings mode="directory"/><LocalMediaTempSettings/></>}
      <div className="ent-account-actions"><button type="button" className="ent-btn" disabled={busy} onClick={() => void confirm('prepare-downgrade')}><Files size={15}/>准备旧版附件</button></div>
    </details>}
  </div>
}
