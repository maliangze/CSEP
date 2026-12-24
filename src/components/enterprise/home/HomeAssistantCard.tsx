import * as Dialog from '@radix-ui/react-dialog'
import { Bot, Check, ChevronRight, FileText, Link, LoaderCircle, MessageSquareShare, Search, Send, Settings, X } from 'lucide-react'
import { useCallback, useContext, useMemo, useRef, useState, type RefObject } from 'react'
import { MediaPreferenceScopeContext } from '../../workspace/media-preference-scope'
import { useWechatShareDraft } from '../../../features/enterprise/use-wechat-share-draft'
import { WechatTranscriptDialog } from '../attachments/WechatTranscriptDialog'
import assistantImage from '../../../assets/home/assistant.svg'
import type { HomeDraft } from '../../../features/enterprise/home-draft'
import { GENERAL_ASSISTANT_ID, generalAssistant } from '../../../features/enterprise/general-assistant'
import { useAttachmentComposer } from '../../../features/enterprise/use-attachment-composer'
import type { ConversationOptions } from '../../../features/enterprise/useEnterpriseWorkspace'
import type { SiliconEmployee } from '../../../features/enterprise/types'
import { ModelSelector } from '../ModelSelector'
import type { AttachmentView } from '../../../shared/attachment-contracts'
import { isSubmitEnter } from '../../../shared/composer-shortcut'
import { EmployeeFace } from '../EmployeeFace'
import { useSpeechInput } from '../../../features/speech/use-speech-input'
import { SpeechInputActions } from '../../speech/SpeechInputActions'
import { ComposerResizeHandle } from '../ComposerResizeHandle'
import { ComposerAddMenu } from './ComposerAddMenu'
import { CONNECTOR_CATALOG } from '../../../features/enterprise/connector-catalog'
import type { ConnectorId } from '../../../shared/connectors'
import { withComposerConnector } from '../../../features/enterprise/composer-connectors'
import { hasConversationInput } from '../../../features/enterprise/conversation-input'
import { useModelPreference } from '../../workspace/model-preference-scope'
import { resolveTaskModel } from '../../../shared/model-preferences'
import { FileMentionChips, FileMentionPicker, useFileMention } from '../attachments/FileMentionPicker'
import { FileMentionEditor } from '../attachments/FileMentionEditor'
import type { AttachmentComposerOperations } from '../attachments/AttachmentComposer'
import { AttachmentDropZone } from '../attachments/AttachmentDropZone'
import { DraftAttachmentPreview } from '../attachments/DraftAttachmentPreview'
import { RunPermissionSelect } from '../arrange/RunSettingsDrawer'
import { defaultConversationRunSettings } from '../../../features/enterprise/run-settings'
import { useConversationPermissionPreference } from '../../../features/enterprise/conversation-permission-scope'

interface Props {
  employees: SiliconEmployee[]
  draft: HomeDraft
  onSubmit: (employeeId: string, text: string, options?: ConversationOptions) => Promise<boolean>
  onCreate: () => void
  onManageConnectors: () => void
  demo: boolean
  busy: boolean
}
interface Editor {
  text: string
  update: (text: string) => void
  version: RefObject<number>
}
interface Attachments {
  attachments: AttachmentView[]
  sessionId?: string
  busy: boolean
  error: string | null
  select: () => void
  operations: RefObject<AttachmentComposerOperations | null>
  remove: (id: string) => void
}

export function HomeAssistantCard(props: Props) {
  const [text, setText] = useState(props.draft.text)
  const version = useRef(0)
  const update = useCallback((value: string) => {
    props.draft.text = value
    version.current++
    setText(value)
  }, [props.draft])
  const editor = { text, update, version }
  return props.demo ? <AssistantForm {...props} editor={editor} /> : <LiveAssistant {...props} editor={editor} />
}

function LiveAssistant(props: Props & { editor: Editor }) {
  const { draft, editor: { update, version } } = props
  const [attachmentError, setAttachmentError] = useState<string | null>(null)
  const target = useMemo(() => ({ kind: 'compose' as const, composerId: props.draft.composerId }), [props.draft.composerId])
  const onPasteEdit = useCallback((input: { text: string; selectionStart: number; selectionEnd: number; editorVersion: number }) => {
    if (input.editorVersion !== version.current) return false
    const text = draft.text
    update(`${text.slice(0, input.selectionStart)}${input.text}${text.slice(input.selectionEnd)}`)
    return true
  }, [draft, update, version])
  const composer = useAttachmentComposer({ target, bindingKey: `${props.draft.composerId}:${props.draft.epoch}`, disabled: props.busy,
    retainedState: props.draft.attachment, onPasteEdit, onPasteStarted: () => setAttachmentError(null), onError: setAttachmentError })
  const operations = useRef<AttachmentComposerOperations | null>(null)
  operations.current = { select: composer.select, addFile: composer.addFile }
  const scope = useContext(MediaPreferenceScopeContext)
  const share = useWechatShareDraft(scope, composer.session?.sessionId, draft.composerId, props.busy || composer.busy, composer.applyWechatShareAttachment)
  return <>
    {share.pending?.requiresOpen && <section className="wechat-share-pending" role="group" aria-labelledby="wechat-share-pending-title">
      <span className="wechat-share-pending-icon" aria-hidden="true"><MessageSquareShare size={20} /></span>
      <div className="wechat-share-pending-copy">
        <strong id="wechat-share-pending-title">收到微信聊天记录</strong>
        <p>预览后可选择加入首页草稿，不会自动发送。</p>
      </div>
      <div className="wechat-share-pending-actions">
        <button type="button" className="wechat-share-pending-dismiss" onClick={share.dismiss}>丢弃</button>
        <button type="button" className="wechat-share-pending-open" disabled={!composer.session || share.busy || props.busy || composer.busy} onClick={() => { void share.open() }}>查看并加入草稿</button>
      </div>
    </section>}
    <AssistantForm {...props} attachment={{ attachments: composer.attachments, sessionId: composer.session?.sessionId, busy: composer.busy || share.busy, error: share.error || attachmentError,
      operations, select: () => { setAttachmentError(null); void composer.select() }, remove: id => { setAttachmentError(null); void composer.remove(id) } }} />
    {share.preview && composer.session && <WechatTranscriptDialog key={share.preview.previewId} preview={share.preview} sessionId={composer.session.sessionId} busy={share.busy} disabled={props.busy || composer.busy} onCancel={share.cancel} onAdd={share.add}
      restoreFocus={() => document.querySelector<HTMLElement>('.sep-home-assistant [aria-label="工作需求"]')?.focus()} />}
  </>
}

function AssistantForm({ employees, draft, onSubmit, onCreate, onManageConnectors, demo, busy, editor, attachment }: Props & { editor: Editor; attachment?: Attachments }) {
  const { defaultModelId } = useModelPreference()
  const { preset: defaultPermission } = useConversationPermissionPreference()
  const [permissionOverride, setPermissionOverride] = useState(draft.permissionPreset)
  const permissionPreset = permissionOverride ?? defaultPermission
  const selectPermission = (preset: NonNullable<HomeDraft['permissionPreset']>) => {
    draft.permissionPreset = preset
    setPermissionOverride(preset)
  }
  const [employeeId, setEmployeeId] = useState(draft.employeeId)
  const [modelId, setModelId] = useState(draft.modelId)
  const [connectorId, setConnectorId] = useState(draft.connectorId)
  const connector = CONNECTOR_CATALOG.find(item => item.id === connectorId)
  const selectConnector = (id?: ConnectorId) => {
    draft.connectorId = id
    setConnectorId(id)
    input.current?.focus()
  }
  const [panel, setPanel] = useState<'employee' | 'demo' | 'file' | null>(null)
  const [query, setQuery] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const speech = useSpeechInput({ contextKey: `home:${draft.composerId}:${employeeId}`, value: editor.text, onChange: editor.update, disabled: demo || busy || submitting || Boolean(attachment?.busy) })
  const input = speech.inputProps.ref
  const submitLock = useRef(false)
  const [error, setError] = useState<string | null>(null)
  const assistant = useMemo(() => generalAssistant(employees.filter(employee => employee.availability !== 'unavailable')), [employees])
  const employee = employeeId === GENERAL_ASSISTANT_ID ? assistant : employees.find(item => item.id === employeeId)
  const pickerEmployees = [assistant, ...employees].filter(item => !query.trim() || `${item.name} ${item.roleName}`.includes(query.trim()))
  const disabled = busy || submitting || Boolean(attachment?.busy) || speech.busy
  const mention = useFileMention({ input, text: editor.text, update: editor.update, attachments: attachment?.attachments ?? [], attachmentSessionId: attachment?.sessionId, operations: attachment?.operations, disabled: disabled || demo, memory: draft.attachment.fileMentions ??= {} })
  const blocked = disabled || mention.pending
  const canSend = !blocked && !mention.invalid && hasConversationInput(mention.submissionText, mention.attachments, mention.attachmentSessionId)
  const selectionProblem = !employee ? '所选员工已不在当前授权列表，请重新选择。'
    : !demo && (employee.availability === 'unavailable' || employee.availability === 'needs-auth' || !employee.allowedModels.length) ? '该员工当前不可用，请检查授权或选择其他员工。' : null
  const models = employee?.allowedModels ?? []
  const selectedModel = resolveTaskModel(models, defaultModelId, modelId)
  const selectEmployee = (id: string) => {
    if (id !== employeeId) {
      draft.modelId = ''
      setModelId('')
    }
    draft.employeeId = id
    setEmployeeId(id)
    setPanel(null)
    setError(null)
    input.current?.focus()
  }
  const selectModel = (nextModelId: string) => { draft.modelId = nextModelId; setModelId(nextModelId); setError(null) }
  const submit = async () => {
    if (!canSend || submitLock.current) return
    if (demo) { setPanel('demo'); return }
    if (selectionProblem) { setError(selectionProblem); return }
    submitLock.current = true
    setSubmitting(true)
    setError(null)
    try {
      const text = withComposerConnector(mention.submissionText, connectorId)
      const success = await onSubmit(employeeId, text, {
        modelId: selectedModel,
        permissions: defaultConversationRunSettings(permissionPreset).permissions,
        attachmentSessionId: mention.attachmentSessionId,
        attachmentRefs: mention.attachments.map(item => ({ attachmentId: item.attachmentId, sha256: item.sha256 })),
      })
      if (success) {
        editor.update('')
        draft.connectorId = undefined
        setConnectorId(undefined)
        draft.permissionPreset = undefined
        setPermissionOverride(undefined)
        draft.attachment.session = null
        draft.attachment.attachments = []
        draft.attachment.fileMentions = {}
        draft.epoch++
      }
    } catch (cause) { setError(cause instanceof Error ? cause.message : '需求发送失败，请重试。') }
    finally { submitLock.current = false; setSubmitting(false) }
  }

  return <section className="sep-home-assistant" aria-label="AI 助手">
    <div className="sep-home-assistant-heading"><img src={assistantImage} width={64} height={64} alt="" /><div><h2>AI 助手</h2><p>我可以帮您完成任务、分析数据、创建内容或调用企业员工</p></div><button type="button" aria-label="打开任务中心" onClick={onCreate}><ChevronRight size={19} aria-hidden /></button></div>
    <AttachmentDropZone className="sep-home-composer" composerId={draft.composerId} editorVersion={editor.version.current} disabled={demo || blocked || !attachment?.sessionId || panel !== null}>
      <ComposerResizeHandle inputRef={input} />
      <FileMentionEditor mention={mention} {...speech.inputProps} {...mention.editorAria} aria-label="工作需求" placeholder="请输入您的需求，例如：帮我分析本月销售数据，生成可视化报表" value={editor.text} onChange={event => mention.change(event.currentTarget, (event.nativeEvent as InputEvent).inputType)} disabled={busy || submitting} rows={2}
        onCompositionStart={() => { speech.inputProps.onCompositionStart(); mention.compositionStart() }}
        onCompositionEnd={event => { speech.inputProps.onCompositionEnd(); mention.compositionEnd(event.currentTarget) }}
        onKeyDown={event => { mention.keyDown(event); speech.inputProps.onKeyDown(event); if (isSubmitEnter(event, speech.isComposing())) { event.preventDefault(); void submit() } }} />
      <FileMentionChips mention={mention} />
      {employeeId !== GENERAL_ASSISTANT_ID ? <div className="sep-home-draft-chips">
        <button type="button" disabled={blocked} title={employee?.name} onClick={() => selectEmployee(GENERAL_ASSISTANT_ID)}><Bot size={12} aria-hidden />{employee?.name ?? '请重新选择员工'}<X size={11} aria-hidden /></button>
      </div> : null}
      {connector ? <div className="sep-home-draft-chips"><button type="button" disabled={blocked} aria-label={`移除${connector.name}连接器`} onClick={() => selectConnector(undefined)}><Link size={12} aria-hidden />{connector.name}<X size={11} aria-hidden /></button></div> : null}
      {attachment && mention.unreferencedAttachments.length ? <div className="sep-home-attachments" aria-label="已添加附件">{mention.unreferencedAttachments.map(item => <div key={item.attachmentId}>
        <DraftAttachmentPreview attachment={item} sessionId={attachment.sessionId} className="ent-attachment-media-trigger is-small" fallback={<FileText size={15} aria-hidden />} />
        <span title={item.displayName}>{item.displayName}<small>{item.extractionStatus === 'failed' ? '解析失败' : item.extractionStatus === 'pending' ? '正在处理' : '已添加'}</small></span>
        <button type="button" disabled={blocked} onClick={() => attachment.remove(item.attachmentId)} aria-label={`移除 ${item.displayName}`}><X size={13} aria-hidden /></button>
      </div>)}</div> : null}
      <div className="sep-home-composer-toolbar"><div className="sep-home-composer-actions">
        <ComposerAddMenu disabled={blocked} demo={demo} selected={connectorId} onFile={() => demo ? setPanel('file') : attachment?.select()} onSelect={selectConnector} onManage={onManageConnectors} />
        {!demo && <FileMentionPicker mention={mention} />}
        <button type="button" disabled={blocked} onClick={() => { setQuery(''); setPanel('employee') }}><Settings size={15} aria-hidden /><span>选择员工</span></button>
        <div className="sep-home-model-control" aria-label="选择模型">
          <ModelSelector models={models} value={selectedModel} title={selectedModel || '模型'} allowEmpty={false} disabled={blocked} onChange={selectModel} />
        </div>
        {!demo && <RunPermissionSelect preset={permissionPreset} onChange={selectPermission} disabled={blocked} conversation />}
      </div><div className="sep-home-composer-send"><SpeechInputActions speech={speech} disabled={demo || busy || submitting || Boolean(attachment?.busy)} /><button type="button" className="sep-home-send" aria-label="发送需求" disabled={!canSend} onClick={() => { void submit() }}>{submitting || attachment?.busy ? <LoaderCircle size={19} aria-hidden /> : <Send size={19} aria-hidden />}</button></div></div>
    </AttachmentDropZone>
    {error || attachment?.error ? <p role="alert" className="sep-home-composer-error">{error ?? attachment?.error}</p> : null}
    <Dialog.Root open={panel !== null} onOpenChange={open => { if (!open) setPanel(null) }}><Dialog.Portal><Dialog.Overlay className="sep-home-dialog-overlay" />
      <Dialog.Content className="sep-home-dialog" aria-describedby="home-assistant-dialog-description" onCloseAutoFocus={event => { event.preventDefault(); input.current?.focus() }}>
        <Dialog.Title>{panel === 'employee' ? '选择员工' : panel === 'file' ? '上传文件' : '演示模式'}</Dialog.Title>
        <Dialog.Description id="home-assistant-dialog-description">{panel === 'employee' ? '选择一位员工协助完成本次工作。' : '当前为首页演示模式，不会创建真实任务或导入本地文件。'}</Dialog.Description>
        {panel === 'employee' ? <><label className="sep-home-picker-search"><Search size={17} aria-hidden /><input aria-label="搜索员工" value={query} onChange={event => setQuery(event.target.value)} placeholder="搜索名称或职能" /></label><div className="sep-home-picker-list">{pickerEmployees.length ? pickerEmployees.map(item => <button type="button" key={item.id} onClick={() => selectEmployee(item.id)} disabled={!demo && (item.availability === 'unavailable' || item.availability === 'needs-auth')}><EmployeeFace employee={item} name={item.name} round /><span><strong>{item.name}</strong><small>{item.roleName}{item.availability === 'unavailable' ? ' · 暂不可用' : item.availability === 'needs-auth' ? ' · 需授权' : ''}</small></span>{employeeId === item.id ? <Check size={18} aria-hidden /> : null}</button>) : <p>没有找到匹配的员工</p>}</div></> : null}
        <Dialog.Close className="sep-home-dialog-done">{panel === 'employee' ? '取消' : '知道了'}</Dialog.Close>
      </Dialog.Content></Dialog.Portal></Dialog.Root>
  </section>
}
