import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { AttachmentFolderPreview, AttachmentImportSession, AttachmentImportTarget, AttachmentView } from '../../shared/attachment-contracts'
import type { ResultFileRequest } from '../../shared/result-files'
import type { FileMentionMemory } from '../../shared/file-mention'

type AttachmentApi = Pick<Window['electronAPI'], 'beginAttachmentImport' | 'selectAttachments' | 'listAttachments' | 'removeAttachment' | 'cancelAttachmentImport' | 'runResultFileAction'> & Partial<Pick<Window['electronAPI'], 'bindAttachmentPaste' | 'onAttachmentPaste' | 'previewAttachmentFolder' | 'importAttachmentFolder' | 'platform'>>

class AttachmentOperationError extends Error {}

/** Owned by a logged-in workspace; the owner disposes open sessions on scope teardown. */
export interface RetainedAttachmentState {
  session: AttachmentImportSession | null
  attachments: AttachmentView[]
  fileMentions?: FileMentionMemory
}

export interface AttachmentComposerOptions {
  onError?: (message: string) => void
  onWarning?: (message: string) => void
  target: AttachmentImportTarget
  bindingKey?: string
  disabled?: boolean
  allowFolderPaste?: boolean
  retainedState?: RetainedAttachmentState
  onPasteEdit?: (input: { operationId: string; composerId: string; text: string; selectionStart: number; selectionEnd: number; editorVersion: number }) => boolean
  onPasteImported?: (operationId: string, attachments: AttachmentView[]) => void
  onPasteStarted?: (operationId: string, source: 'paste' | 'drop') => void
  onSelectStarted?: () => void
  onSelectFinished?: (attachments: AttachmentView[] | null) => void
}

export function useAttachmentComposer({ target, bindingKey = '', disabled = false, allowFolderPaste = false, retainedState, onError, onWarning, onPasteEdit, onPasteImported, onPasteStarted, onSelectStarted, onSelectFinished }: AttachmentComposerOptions) {
  const [session, setSession] = useState<AttachmentImportSession | null>(retainedState?.session ?? null)
  const [attachments, setAttachments] = useState<AttachmentView[]>(retainedState?.attachments ?? [])
  const [busy, setBusy] = useState(false)
  const [folderPaste, setFolderPaste] = useState<string | null>(null)
  const [folderPreview, setFolderPreview] = useState<AttachmentFolderPreview | null>(null)
  const onErrorRef = useRef(onError)
  onErrorRef.current = onError
  const reportError = useCallback((message: string) => onErrorRef.current?.(message), [])
  const warningRef = useRef(onWarning)
  warningRef.current = onWarning
  const reportSkipped = useCallback((names?: string[]) => {
    if (names?.length) warningRef.current?.(`已跳过 ${names.length} 个空文件：\n${names.join('\n')}`)
  }, [])
  const attempted = useRef(false)
  const busyRef = useRef(false)
  const disabledRef = useRef(disabled)
  disabledRef.current = disabled
  const bindDispose = useRef<(() => void) | null>(null)
  const generation = useRef(0)
  const identityGeneration = useRef(0)
  const identityKey = `${bindingKey}:${JSON.stringify(target)}`
  const identityRef = useRef(identityKey)
  const pasteHandledRef = useRef(new Set<string>())
  const generatedComposerId = useRef(`composer-${crypto.randomUUID()}`)
  const composerId = target.kind === 'compose' ? target.composerId : generatedComposerId.current
  const api = (typeof window === 'undefined' ? undefined : window.electronAPI) as AttachmentApi
  const folderEnabled = allowFolderPaste && api?.platform === 'win32' && !!api.previewAttachmentFolder && !!api.importAttachmentFolder
  const retention = useRef(retainedState)
  const sending = useRef(new Map<string, { detached: boolean }>())
  const holdSession = (sessionId: string) => {
    const hold = { detached: false }
    const sessions = sending.current
    sessions.set(sessionId, hold)
    return () => {
      if (sessions.get(sessionId) !== hold) return
      sessions.delete(sessionId)
      if (hold.detached) void api.cancelAttachmentImport({ sessionId })
    }
  }
  const releaseSession = useCallback((sessionId: string) => {
    const hold = sending.current.get(sessionId)
    if (hold) hold.detached = true
    else void api.cancelAttachmentImport({ sessionId })
  }, [api])
  retention.current = retainedState
  useLayoutEffect(() => {
    if (retainedState) { retainedState.session = session; retainedState.attachments = attachments }
  }, [retainedState, session, attachments])
  const onPasteImportedRef = useRef(onPasteImported)
  useEffect(() => { onPasteImportedRef.current = onPasteImported }, [onPasteImported])
  const onPasteStartedRef = useRef(onPasteStarted)
  useEffect(() => { onPasteStartedRef.current = onPasteStarted }, [onPasteStarted])
  const onPasteEditRef = useRef(onPasteEdit)
  useEffect(() => { onPasteEditRef.current = onPasteEdit }, [onPasteEdit])
  const onSelectStartedRef = useRef(onSelectStarted)
  useEffect(() => { onSelectStartedRef.current = onSelectStarted }, [onSelectStarted])
  const onSelectFinishedRef = useRef(onSelectFinished)
  useEffect(() => { onSelectFinishedRef.current = onSelectFinished }, [onSelectFinished])

  const begin = useCallback(async (): Promise<AttachmentImportSession | null> => {
    if (disabled || busyRef.current) return null
    busyRef.current = true
    setBusy(true)
    attempted.current = true
    const currentGeneration = ++generation.current
    try {
      const result = await api.beginAttachmentImport({ target })
      if (!result.success || !result.data) throw new AttachmentOperationError(result.error?.message || '附件会话创建失败，请联系平台管理员')
      if (currentGeneration !== generation.current) {
        void api.cancelAttachmentImport({ sessionId: result.data.sessionId })
        return null
      }
      setSession(result.data)
      setAttachments(result.data.attachments)
      return result.data
    } catch (cause) {
      if (currentGeneration === generation.current) reportError(cause instanceof AttachmentOperationError ? cause.message : '附件会话创建失败，请联系平台管理员')
      return null
    } finally {
      if (currentGeneration === generation.current) {
        busyRef.current = false
        setBusy(false)
      }
    }
  }, [api, disabled, target, reportError])

  // Rebind an existing retained import session without creating another session.
  useEffect(() => {
    if (!session || !api?.bindAttachmentPaste) return
    const dispose = api.bindAttachmentPaste({ composerId, sessionId: session.sessionId, target, isEnabled: () => !disabledRef.current && !busyRef.current,
      onPasteEdit: input => onPasteEditRef.current?.(input) ?? false,
      onFolderPaste: folderEnabled ? pasteId => { setFolderPaste(pasteId); setFolderPreview(null) } : undefined })
    bindDispose.current = dispose
    return () => { dispose(); if (bindDispose.current === dispose) bindDispose.current = null }
    // target identity is represented by identityKey, avoiding a new binding for every keystroke.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api, composerId, folderEnabled, identityKey, session])

  const viewFolder = useCallback(async () => {
    if (!api?.previewAttachmentFolder || !folderPaste || !session || disabledRef.current || busyRef.current) return
    const requestGeneration = generation.current
    busyRef.current = true
    setBusy(true)
    try {
      const result = await api.previewAttachmentFolder({ composerId, sessionId: session.sessionId, pasteId: folderPaste })
      if (requestGeneration !== generation.current) return
      if (result.success && result.data) setFolderPreview(result.data)
      else reportError(result.error?.message || '无法查看素材，请重新粘贴文件夹路径。')
    } catch {
      if (requestGeneration === generation.current) reportError('无法查看素材，请重新粘贴文件夹路径。')
    } finally {
      if (requestGeneration === generation.current) { busyRef.current = false; setBusy(false) }
    }
  }, [api, composerId, folderPaste, reportError, session])

  const importFolder = useCallback(async (candidateIds: string[]) => {
    if (!api?.importAttachmentFolder || !session || !folderPreview || disabledRef.current || busyRef.current) return
    const requestGeneration = generation.current
    busyRef.current = true
    setBusy(true)
    try {
      const result = await api.importAttachmentFolder({ sessionId: session.sessionId, previewId: folderPreview.previewId, candidateIds })
      if (requestGeneration !== generation.current) return
      if (!result.success || !result.data) throw new AttachmentOperationError(result.error?.message || '无法添加素材，请重试。')
      setSession(result.data)
      setAttachments(result.data.attachments)
      setFolderPaste(null)
    } catch (error) {
      if (requestGeneration !== generation.current) return
      reportError(error instanceof AttachmentOperationError ? error.message : '无法添加素材，请重试。')
      const latest = await api.listAttachments({ sessionId: session.sessionId }).catch(() => null)
      if (requestGeneration === generation.current && latest?.success) setAttachments(Array.isArray(latest.data) ? latest.data : latest.data?.attachments ?? [])
    } finally {
      if (requestGeneration === generation.current) { setFolderPreview(null); busyRef.current = false; setBusy(false) }
    }
  }, [api, folderPreview, reportError, session])

  const select = useCallback(async (single = false) => {
    if (disabledRef.current || busyRef.current) return null
    const identity = identityGeneration.current
    const current = session ?? await begin()
    if (identity !== identityGeneration.current) return null
    if (!current) {
      if (single) throw new AttachmentOperationError('附件会话未就绪，请重试。')
      return null
    }
    const requestGeneration = generation.current
    onSelectStartedRef.current?.()
    let selectedItems: AttachmentView[] | null = null
    busyRef.current = true
    setBusy(true)
    try {
      const result = await api.selectAttachments({ sessionId: current.sessionId, ...(single ? { single: true } : {}) })
      if (requestGeneration !== generation.current) return null
      if (!result.success) throw new AttachmentOperationError(result.error?.message || '选择附件失败，请联系平台管理员')
      selectedItems = Array.isArray(result.data) ? result.data : result.data?.attachments ?? []
      setAttachments(selectedItems)
      reportSkipped(result.skippedEmpty)
      return result.cancelled || (single && result.skippedEmpty?.length) ? null : selectedItems
    } catch (cause) {
      if (requestGeneration !== generation.current) return null
      const message = cause instanceof AttachmentOperationError ? cause.message : '选择附件失败，请联系平台管理员'
      reportError(message)
      const latest = await api.listAttachments({ sessionId: current.sessionId }).catch(() => null)
      if (requestGeneration === generation.current && latest?.success) {
        selectedItems = Array.isArray(latest.data) ? latest.data : latest.data?.attachments ?? []
        setAttachments(selectedItems)
      }
      if (single && requestGeneration === generation.current) throw new AttachmentOperationError(message)
      return null
    } finally {
      if (requestGeneration === generation.current) {
        onSelectFinishedRef.current?.(selectedItems)
        busyRef.current = false
        setBusy(false)
      }
    }
  }, [api, begin, session, reportError, reportSkipped])

  const addFile = useCallback(async (file: ResultFileRequest): Promise<AttachmentView[] | undefined> => {
    const identity = identityGeneration.current
    if (disabledRef.current || busyRef.current) throw new AttachmentOperationError('对话框正在处理，请稍后重试。')
    const current = session ?? await begin()
    if (identity !== identityGeneration.current) return
    if (!current) throw new AttachmentOperationError('附件会话未就绪，请重试。')
    const requestGeneration = generation.current
    busyRef.current = true
    setBusy(true)
    try {
      const result = await api.runResultFileAction({ action: 'attach', file, sessionId: current.sessionId })
      if (requestGeneration !== generation.current) return
      if (!result.success || !result.data) throw new AttachmentOperationError(result.error?.message || '无法添加附件，请重试。')
      setSession(result.data)
      setAttachments(result.data.attachments)
      return result.data.attachments
    } catch (error) {
      if (requestGeneration === generation.current) throw error instanceof AttachmentOperationError ? error : new AttachmentOperationError('无法添加附件，请重试。')
    } finally {
      if (requestGeneration === generation.current) { busyRef.current = false; setBusy(false) }
    }
  }, [api, begin, session])

  useEffect(() => {
    if (api && !session && !busy && !disabled && !attempted.current) void begin()
  }, [api, begin, busy, disabled, session])

  useEffect(() => {
    if (!session || !api.onAttachmentPaste) return
    const currentIdentity = identityGeneration.current
    const pasteOperations = new Set<string>()
    const inFlight = new Set<string>()
    return api.onAttachmentPaste(event => {
      if (event.composerId !== composerId || event.sessionId !== session.sessionId) return
      if (event.status === 'started') {
        pasteOperations.add(event.operationId)
        inFlight.add(event.operationId)
        busyRef.current = true
        setBusy(true)
        onPasteStartedRef.current?.(event.operationId, event.source ?? 'paste')
        return
      }
      if (!pasteOperations.delete(event.operationId)) return
      if (pasteHandledRef.current.has(event.operationId)) return
      pasteHandledRef.current.add(event.operationId)
      const failed = event.status === 'failed'
      if (failed) reportError(event.error || '附件导入失败，请联系平台管理员')
      // Keep sending disabled until the imported attachments are in the draft.
      void api.listAttachments({ sessionId: session.sessionId }).then(result => {
        if (currentIdentity !== identityGeneration.current) return
        if (result.success) {
          const items = Array.isArray(result.data) ? result.data : result.data?.attachments ?? []
          setAttachments(items)
          if (!failed) reportSkipped(event.skippedEmpty)
          if (failed || event.status === 'completed') onPasteImportedRef.current?.(event.operationId, items)
        }
        else if (!failed) reportError(result.error?.message || '读取附件列表失败，请联系平台管理员')
      }).catch(() => {
        if (!failed && currentIdentity === identityGeneration.current) reportError('读取附件列表失败，请联系平台管理员')
      }).finally(() => {
        if (currentIdentity !== identityGeneration.current) return
        inFlight.delete(event.operationId)
        busyRef.current = inFlight.size > 0
        setBusy(busyRef.current)
      })
    })
  }, [api, composerId, session, reportError, reportSkipped])

  const remove = useCallback(async (attachmentId: string) => {
    if (!session) return
    const requestGeneration = generation.current
    try {
      const result = await api.removeAttachment({ sessionId: session.sessionId, attachmentId })
      if (requestGeneration !== generation.current) return
      if (!result.success) reportError(result.error?.message || '移除附件失败，请联系平台管理员')
      else setAttachments(items => items.filter(item => item.attachmentId !== attachmentId))
    } catch { if (requestGeneration === generation.current) reportError('移除附件失败，请联系平台管理员') }
  }, [api, session, reportError])

  const sessionRef = useRef<AttachmentImportSession | null>(session)
  useEffect(() => { sessionRef.current = session }, [session])
  useLayoutEffect(() => {
    if (identityRef.current === identityKey) return
    identityRef.current = identityKey
    identityGeneration.current += 1
    pasteHandledRef.current.clear()
    generation.current += 1
    busyRef.current = false
    bindDispose.current?.()
    bindDispose.current = null
    const current = sessionRef.current
    sessionRef.current = null
    if (current?.status === 'open') releaseSession(current.sessionId)
    setSession(null)
    setAttachments([])
    setFolderPaste(null)
    setFolderPreview(null)
    setBusy(false)
    attempted.current = false
  }, [api, identityKey, releaseSession])
  useEffect(() => () => {
    attempted.current = false
    generation.current += 1
    identityGeneration.current += 1
    busyRef.current = false
    setBusy(false)
    bindDispose.current?.()
    bindDispose.current = null
    const current = sessionRef.current
    if (!retention.current && current?.status === 'open') releaseSession(current.sessionId)
  }, [releaseSession])

  const applyWechatShareAttachment = (updated: AttachmentImportSession) => {
    if (session?.sessionId !== updated.sessionId || identityRef.current !== identityKey) return
    setSession(updated)
    setAttachments(updated.attachments)
  }

  return { session, attachments, busy, select, remove, composerId, addFile, holdSession, applyWechatShareAttachment, folderPaste: !!folderPaste, folderPreview,
    viewFolder, importFolder, closeFolder: () => setFolderPreview(null) }
}

