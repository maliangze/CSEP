import { ArrowDown, Check, Send, SkipForward, StopCircle, X } from 'lucide-react';
import { useCallback, useContext, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type Ref } from 'react';
import type { ReactNode, SetStateAction } from 'react';
import { isSubmitEnter } from '../../shared/composer-shortcut';
import type { WorkItem } from '../../features/enterprise/types';
import { useDrawer } from '../../features/enterprise/use-drawer';
import type { EnterpriseWorkspace } from '../../features/enterprise/useEnterpriseWorkspace';
import { EmployeeFace } from './EmployeeFace';
import '../../styles/conversation.css';
import { useSpeechInput } from '../../features/speech/use-speech-input';
import { SpeechInputActions } from '../speech/SpeechInputActions';
import { AttachmentComposer, type AttachmentComposerOperations } from './attachments/AttachmentComposer';
import { AttachmentDropZone } from './attachments/AttachmentDropZone';
import { FileMentionChips, FileMentionPicker, useFileMention, type MentionCandidate } from './attachments/FileMentionPicker';
import { FileMentionEditor } from './attachments/FileMentionEditor';
import { resultFileRequest } from '../workspace/ResultFileCard';
import { useConversationMedia } from '../../features/enterprise/conversation-media';
import type { AttachmentImportSession, AttachmentView } from '../../shared/attachment-contracts';
import { ConversationSessionsContext, createConversationSessions } from '../../features/enterprise/conversation-sessions';
import { generalAssistant, GENERAL_ASSISTANT_ID } from '../../features/enterprise/general-assistant';
import { KnowledgeSelector } from './KnowledgeSelector';
import { noKnowledgeSelection } from '../../shared/knowledge-selection';
import { useConversationQueue } from '../../features/enterprise/use-conversation-queue';
import { ConversationQueueDock, type ConversationQueueItemView } from './ConversationQueueDock';
import { ConversationMessages, ConversationMessagesView } from './ConversationMessages';
import { withComposerConnector } from '../../features/enterprise/composer-connectors';
import { hasConversationInput } from '../../features/enterprise/conversation-input';
import { ContextUsageIndicator } from '../workspace/ContextUsageIndicator';
import { ModelSelector } from './ModelSelector';
import { ConversationEmployeePicker } from './ConversationEmployeePicker';
import { mediaRetryNotice, type MediaRetryState } from '../../shared/media-retry';
import { FileAttachmentTarget, type AddFileToConversation } from '../workspace/file-menu-actions';
import { conversationScheduleDraftActionText, type ConversationScheduleDraftAction } from '../../shared/scheduled-creation';
import { WECHAT_CONNECTOR_NAME, type WechatConnectorState } from '../../shared/wechat-connector';
import { useWechatState } from '../../features/enterprise/use-wechat-state';
import { WechatMediaButton } from './WechatMediaButton';
import { ScheduledFollowupPrompts } from './scheduled/ScheduledFollowupPrompts';
import '../../styles/video-artifacts.css';

const FOLLOW_THRESHOLD_PX = 48;

interface Props {
  work: WorkItem;
  workspace: EnterpriseWorkspace;
  onClose: () => void;
}

/** 流程工作仍使用抽屉；对话式直接复用同一消息区，不开启模态焦点锁。 */
export function WorkTalkDrawer({ work, workspace, onClose }: Props) {
  const panel = useDrawer(onClose);
  return (
    <>
      <div className="ent-drawer-back" role="presentation" onMouseDown={onClose} />
      <aside className="ent-drawer wide" role="dialog" aria-modal="true" aria-labelledby="ent-talk-title" ref={panel}>
        <WorkConversation key={`${workspace.attachmentScopeKey}:${work.id}`} work={work} workspace={workspace} onClose={onClose} />
      </aside>
    </>
  );
}

interface ConversationProps {
  addFileRef?: Ref<AddFileToConversation>;
  work: WorkItem;
  workspace: EnterpriseWorkspace;
  onClose?: () => void;
  mediaRetryState?: MediaRetryState;
  onSkippedChange?: (skipped: boolean) => void;
  onSwitchingChange?: (switching: boolean) => void;
  beforeMessages?: ReactNode;
  beforeComposer?: ReactNode;
  openScriptPanel?: (panel: 'process' | 'results') => void;
  rerunDisabled?: boolean;
  followupPermission?: 'workspace-edit' | 'full-local';
}

export function WorkConversation(props: ConversationProps): React.JSX.Element {
  const { state } = useWechatState();
  const linked = state.taskId === props.work.id;
  const generalWechat = linked && (props.work.fromWechat || props.work.currentEmployeeId === GENERAL_ASSISTANT_ID);
  const modelScope = generalWechat ? `${props.workspace.attachmentScopeKey}:${props.work.id}` : null;
  const [options, setOptions] = useState<{ scope: string; models: string[] }>();
  const [modelError, setModelError] = useState<string>();
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    setModelError(undefined);
    setOptions(undefined);
    if (!modelScope) return;
    let active = true;
    const fallback = '微信可用模型加载失败，请重试。';
    void window.electronAPI.getEnabledModels('general').then(result => {
      if (!active) return;
      if (result.success && result.data) setOptions({ scope: modelScope, models: result.data.map(model => model.modelId) });
      else setModelError(result.error?.message || fallback);
    }).catch(() => { if (active) setModelError(fallback); });
    return () => { active = false; };
  }, [modelScope, retry]);
  const wechatModels = modelScope ? options?.scope === modelScope ? options.models : [] : undefined;
  const modelFeedback = modelScope && modelError ? <span role="status">{modelError} <button type="button" className="ent-btn ghost" onClick={() => setRetry(value => value + 1)}>重试</button></span> : null;
  return props.work.fromWechat
    ? <WechatConversationRecord {...props} state={state} models={wechatModels ?? []} modelFeedback={modelFeedback} />
    : <EditableConversation {...props} wechatModels={wechatModels} modelFeedback={modelFeedback} />;
}

function WechatConversationRecord({ work, workspace, onClose, state, models, modelFeedback }: ConversationProps & {
  state: WechatConnectorState; models: string[]; modelFeedback: ReactNode;
}): React.JSX.Element {
  const currentChat = state.taskId === work.id;
  const connected = currentChat && (state.status === 'online' || state.status === 'retrying');
  const modelLocked = workspace.busy || work.isActive || workspace.isSwitchingModel(work.id);
  const canSendMedia = currentChat && state.status === 'online' && typeof window.electronAPI?.sendWechatMedia === 'function';
  const status = work.isActive ? '正在处理微信消息' : canSendMedia ? '微信已连接'
    : currentChat && state.status === 'rebind' ? '微信需要重新扫码' : '微信会话记录 · 只读';
  const body = useRef<HTMLDivElement>(null);
  const follow = useRef(true);
  useLayoutEffect(() => { if (follow.current && body.current) body.current.scrollTop = body.current.scrollHeight; }, [work.messages]);
  return <>
    <header className="ent-drawer-head"><div className="ent-drawer-id"><h2 id="ent-talk-title">{WECHAT_CONNECTOR_NAME}</h2></div>
      {onClose ? <button type="button" className="ent-icon-btn" onClick={onClose} aria-label="关闭对话"><X size={15} aria-hidden /></button> : null}</header>
    <div className="ent-drawer-body ent-conversation-body" ref={body} onScroll={event => {
      const node = event.currentTarget;
      follow.current = node.scrollHeight - node.scrollTop - node.clientHeight < FOLLOW_THRESHOLD_PX;
    }}><div className="ent-talk"><ConversationMessagesView work={work} employees={workspace.employees}
      preparing={false} loading={false} error={null} runs={[]} onReload={() => undefined} /></div></div>
    <div className="ent-drawer-foot ent-wechat-conversation-foot">
      <p className="ent-conversation-status" role="status">{status}</p>
      {modelFeedback}
      {connected ? <ModelSelector models={models} value={work.modelId ?? ''} title={modelLocked ? '请等待当前回复结束后切换模型' : '微信回复模型'}
        allowEmpty={false} disabled={modelLocked} onChange={modelId => { if (modelId !== work.modelId) void workspace.switchModel(work.id, modelId); }} /> : null}
      {canSendMedia ? <WechatMediaButton key={work.id} taskId={work.id} label="发送附件到微信" /> : null}
    </div>
  </>;
}

function EditableConversation({ work, workspace, onClose, mediaRetryState = 'clear', onSkippedChange, onSwitchingChange, addFileRef, beforeMessages, openScriptPanel, beforeComposer, rerunDisabled = true, followupPermission, wechatModels, modelFeedback }: ConversationProps & {
  wechatModels?: string[]; modelFeedback: ReactNode;
}): React.JSX.Element {
  const queued = useConversationQueue(work.id, workspace.attachmentScopeKey);
  const refreshQueue = queued.refresh;
  const prioritizeQueue = queued.prioritize;
  const [handoffFromRunId, setHandoffFromRunId] = useState<string | null | undefined>(undefined);
  const handoffPending = handoffFromRunId !== undefined;
  const queueSwitching = queued.switching === true || queued.queue.switching === true;
  const isSwitching = queueSwitching || handoffPending;
  const skipped = queued.queue.skipped === true;
  useEffect(() => { onSkippedChange?.(skipped); }, [onSkippedChange, skipped]);
  useEffect(() => { onSwitchingChange?.(isSwitching); }, [onSwitchingChange, isSwitching]);
  useEffect(() => () => { onSwitchingChange?.(false); }, [onSwitchingChange]);
  useEffect(() => {
    if (handoffFromRunId === undefined) return;
    const switchedToNewRun = work.isActive === true && (handoffFromRunId === null ? !queueSwitching : work.activeRunId !== handoffFromRunId);
    if (switchedToNewRun || work.status === 'failed' || (!queueSwitching && work.status === 'completed') || queued.queue.paused || queued.queue.failed !== null) {
      setHandoffFromRunId(undefined);
      return;
    }
    if (!queueSwitching) {
      const timer = setTimeout(() => setHandoffFromRunId(undefined), 1500);
      return () => clearTimeout(timer);
    }
  }, [handoffFromRunId, queueSwitching, work.isActive, work.activeRunId, work.status, queued.queue.paused, queued.queue.failed]);
  const handlePrioritize = useCallback(async (entryId: string) => {
    setHandoffFromRunId(work.activeRunId ?? null);
    const ok = await prioritizeQueue(entryId);
    if (ok === false) setHandoffFromRunId(undefined);
  }, [prioritizeQueue, work.activeRunId]);
  const turnStateRef = useRef<string | null>(null);
  useEffect(() => {
    const signature = `${work.isActive === true}:${work.activeRunId ?? ''}:${work.status}:${work.lastRunId ?? ''}:${work.messages.length}:${work.updatedAt}`;
    if (turnStateRef.current === null) {
      turnStateRef.current = signature;
      return;
    }
    if (turnStateRef.current !== signature) {
      turnStateRef.current = signature;
      void refreshQueue();
    }
  }, [refreshQueue, work.isActive, work.activeRunId, work.status, work.lastRunId, work.messages.length, work.updatedAt]);
  const inheritedSessions = useContext(ConversationSessionsContext);
  const [localSessions] = useState(() => createConversationSessions(sessionId => { void window.electronAPI.cancelAttachmentImport({ sessionId }).catch(() => undefined); }));
  const sessions = inheritedSessions ?? localSessions;
  const [savedSession] = useState(() => sessions.get(work.id));
  const retainedAttachments = savedSession.attachment;
  useLayoutEffect(() => { sessions.retain(work.id, savedSession); }, [sessions, work.id, savedSession]);
  useEffect(() => { if (!inheritedSessions) return localSessions.retainOwner(); }, [inheritedSessions, localSessions]);
  const body = useRef<HTMLDivElement | null>(null);
  useSyncExternalStore(savedSession.subscribe, () => savedSession.revision, () => savedSession.revision);
  const sending = savedSession.sending;
  const pendingEmployeeId = workspace.pendingEmployeeId(work.id);
  const switchingEmployee = !!pendingEmployeeId;
  const switchingModel = workspace.isSwitchingModel(work.id);
  const configurationPending = switchingEmployee || switchingModel;
  const conversationBusy = workspace.busy || configurationPending;
  const draft = savedSession.draft;
  const setDraft = useCallback((update: SetStateAction<string>) => {
    savedSession.setDraft(typeof update === 'function' ? update(savedSession.draft) : update);
  }, [savedSession]);
  const [attachments, setAttachments] = useState<AttachmentView[]>(retainedAttachments.attachments);
  const [attachmentSession, setAttachmentSession] = useState<AttachmentImportSession | null>(retainedAttachments.session);
  const [attachmentsBusy, setAttachmentsBusy] = useState(false);
  const importFileRef = useRef<AddFileToConversation>(null);
  const attachmentOps = useRef<AttachmentComposerOperations>(null);
  const knowledge = savedSession.knowledge ?? work.knowledge ?? noKnowledgeSelection();
  const setKnowledge = savedSession.setKnowledge;
  useEffect(() => {
    let active = true;
    if (savedSession.knowledge === undefined) {
      void window.electronAPI.listTaskRuns(work.id).then(result => {
        if (!active || savedSession.knowledge !== undefined || !result.success) return;
        const latest = [...(result.runs ?? [])].sort((a, b) => b.startedAt - a.startedAt)[0];
        const restored = latest?.knowledge ?? work.knowledge ?? noKnowledgeSelection();
        savedSession.setKnowledge(restored.mode === 'manual' ? { ...restored, sources: [] } : restored);
      }).catch(() => undefined);
    }
    return () => { active = false; };
  }, [savedSession, work.id, work.knowledge]);
  const [attachmentListContainer, setAttachmentListContainer] = useState<HTMLDivElement | null>(null);
  const composerId = useMemo(() => `conversation-${work.id}`, [work.id]);
  const [editorVersion, setEditorVersion] = useState(0);
  const onPasteEdit = useCallback(({ text: pasted, selectionStart, selectionEnd, editorVersion: pastedVersion }: { text: string; selectionStart: number; selectionEnd: number; editorVersion: number }) => {
    if (pastedVersion !== editorVersion) return false;
    setDraft(current => `${current.slice(0, selectionStart)}${pasted}${current.slice(selectionEnd)}`);
    setEditorVersion(version => version + 1);
    return true;
  }, [editorVersion, setDraft]);
  const speech = useSpeechInput({ contextKey: `work:${work.id}`, value: draft, onChange: setDraft, disabled: workspace.busy });
  const mediaState = useConversationMedia(work.id, workspace.attachmentScopeKey);
  const candidates = useMemo(() => {
    const history = new Map<string, MentionCandidate>();
    let round = 0;
    for (const message of work.messages ?? []) {
      if (message.role === 'user') round++;
      for (const item of message.attachments ?? []) history.set(item.attachmentId, { key: `history:${item.attachmentId}`, name: item.displayName, source: '本会话历史', detail: `第 ${round} 轮`, file: { taskId: work.id, attachmentId: item.attachmentId, sha256: item.sha256 } });
    }
    const results = (work.deliverables ?? []).flatMap<MentionCandidate>(item => {
      const file = resultFileRequest(work.id, item);
      return file ? [{ key: `result:${item.id}`, name: item.name, source: '本工作成果', detail: item.nodeTitle, file }] : [];
    });
    const media = mediaState.results.flatMap<MentionCandidate>(({ file, request }) => request ? [{ key: `media:${file.id}`, name: file.name, source: '本工作成果', file: request }] : []);
    return [...Array.from(history.values()).reverse(), ...results, ...media];
  }, [work.id, work.messages, work.deliverables, mediaState.results]);
  const mention = useFileMention({ input: speech.inputProps.ref, text: draft, update: value => { setDraft(value); setEditorVersion(version => version + 1); }, attachments, attachmentSessionId: attachmentSession?.sessionId, operations: attachmentOps, candidates, disabled: workspace.busy || sending || speech.busy || attachmentsBusy, memory: retainedAttachments.fileMentions ??= {} });
  const over = !isSwitching && (work.status === 'completed' || work.status === 'paused' || work.status === 'failed');

  const followsLatest = useRef(savedSession.followsLatest);
  const [hasNewContent, setHasNewContent] = useState(false);
  useLayoutEffect(() => {
    if (body.current) body.current.scrollTop = savedSession.scrollTop;
  }, [savedSession]);
  const latestMessage = work.messages.at(-1);
  const latestMessageId = latestMessage?.id;
  const latestContent = latestMessage?.content;
  const hasInitialInput = Boolean(work.goal.trim() || work.hasInitialAttachments);
  const preparing = (queued.queue.preparing === true || queued.queue.preparing === undefined && hasInitialInput && !work.lastRunId) && work.status === 'arranging' && !work.isActive;
  const unstarted = queued.queue.preparing === false && hasInitialInput && work.status === 'arranging' && !work.isActive && !work.lastRunId;
  const isReplying = work.isActive === true || preparing || isSwitching;
  const modelEmployeeId = pendingEmployeeId ?? work.currentEmployeeId;
  const models = modelEmployeeId === GENERAL_ASSISTANT_ID
    ? wechatModels ?? generalAssistant(workspace.myEmployees.filter(item => item.availability !== 'unavailable')).allowedModels
    : workspace.myEmployees.find(item => item.id === modelEmployeeId)?.allowedModels ?? [];
  const configurationLocked = workspace.busy || sending || queued.busy || isReplying || queued.queue.items.length > 0 || !!queued.queue.failed || !!work.scheduledOrigin;
  const hasStreamingReply = work.messages.some(message => message.id === `${work.id}-streaming`);
  const blockedRetry = !skipped && !isSwitching && mediaRetryState !== 'clear' && (!!queued.queue.failed || work.status === 'failed' || work.status === 'paused');
  const canSkip = blockedRetry && mediaRetryState !== 'checking' && !!queued.queue.skipToken && !isReplying;
  const statusText = switchingEmployee ? switchingModel ? '正在切换员工和模型…' : '正在切换员工…'
    : switchingModel ? '正在切换模型…'
    : isSwitching ? '正在切换处理新消息…'
    : skipped && !isReplying ? (queued.queue.paused ? '未完成的请求已跳过，新消息队列已暂停' : '已跳过未完成的请求，可以发送新消息')
    : blockedRetry && !isReplying ? mediaRetryNotice(mediaRetryState)
    : work.status === 'completed' ? '本轮回复已完成，可继续提问'
    : work.status === 'paused' ? '工作已终止，已收到的内容仍保留'
      : work.status === 'failed' ? '本轮回复中断，请查看提示后重试'
        : work.status === 'waiting-user' ? '等待你的确认'
          : preparing ? '正在准备执行，请稍候…'
          : work.status === 'arranging' && !isReplying ? '尚未开始'
            : work.status === 'arranging' ? '正在排队，请稍候'
          : hasStreamingReply ? '正在回复…' : '正在处理，请稍候…';

  const scrollToLatest = () => {
    followsLatest.current = true;
    setHasNewContent(false);
    const node = body.current;
    if (node) node.scrollTop = node.scrollHeight;
  };

  // 只在消息实际改变时跟随；向上阅读时不因后续 token 抢走滚动位置。
  useEffect(() => {
    const node = body.current;
    if (!node) return;
    if (followsLatest.current) node.scrollTop = node.scrollHeight;
    else setHasNewContent(true);
  }, [latestMessageId, latestContent]);

  useEffect(() => {
    const node = body.current;
    const content = node?.querySelector('.ent-talk');
    if (!node || !content) return;
    const observer = new ResizeObserver(() => {
      if (followsLatest.current) node.scrollTop = node.scrollHeight;
      else setHasNewContent(true);
    });
    observer.observe(content);
    return () => observer.disconnect();
  }, [savedSession]);

  const [editingQueueItem, setEditingQueueItem] = useState<{ item: ConversationQueueItemView; previousDraft: string } | null>(null);
  const removeQueueItem = queued.remove;
  const focusComposerAtEnd = useCallback((textLength?: number) => {
    requestAnimationFrame(() => {
      const input = speech.inputProps.ref.current;
      if (!input) return;
      input.focus();
      const end = textLength ?? input.value.length;
      input.setSelectionRange(end, end);
    });
  }, [speech.inputProps.ref]);
  useEffect(() => {
    if (editingQueueItem && !queued.queue.items.some(item => item.id === editingQueueItem.item.id)) {
      setEditingQueueItem(null);
    }
  }, [editingQueueItem, queued.queue.items]);
  const cancelQueueEdit = useCallback(() => {
    if (!editingQueueItem) return;
    const restored = editingQueueItem.previousDraft;
    setEditingQueueItem(null);
    setDraft(restored);
    setEditorVersion(version => version + 1);
    focusComposerAtEnd(restored.length);
  }, [editingQueueItem, focusComposerAtEnd, setDraft]);
  const handleEditQueueItem = useCallback(async (item: ConversationQueueItemView) => {
    if (item.editable === false) return;
    if (item.attachmentNames.length === 0) {
      const removed = await removeQueueItem(item.id);
      if (!removed) return;
      const baseDraft = editingQueueItem ? editingQueueItem.previousDraft : savedSession.draft;
      if (editingQueueItem) setEditingQueueItem(null);
      const nextDraft = baseDraft.trim() ? `${baseDraft.trimEnd()}\n${item.prompt}` : item.prompt;
      setDraft(nextDraft);
      setEditorVersion(version => version + 1);
      focusComposerAtEnd(nextDraft.length);
      return;
    }
    const previousDraft = editingQueueItem ? editingQueueItem.previousDraft : savedSession.draft;
    setEditingQueueItem({ item, previousDraft });
    setDraft(item.prompt);
    setEditorVersion(version => version + 1);
    focusComposerAtEnd(item.prompt.length);
  }, [editingQueueItem, focusComposerAtEnd, removeQueueItem, savedSession, setDraft]);
  const handleRemoveQueueItem = useCallback(async (entryId: string) => {
    const ok = await removeQueueItem(entryId);
    if (ok && editingQueueItem?.item.id === entryId) {
      setDraft(editingQueueItem.previousDraft);
      setEditorVersion(version => version + 1);
      setEditingQueueItem(null);
    }
    return ok;
  }, [editingQueueItem, removeQueueItem, setDraft]);

  const canSend = editingQueueItem
    ? (Boolean(mention.submissionText.trim()) || editingQueueItem.item.attachmentNames.length > 0)
      && !conversationBusy && !queued.busy && !sending && !speech.busy && !attachmentsBusy && !mention.invalid && !mention.pending
    : hasConversationInput(mention.submissionText, mention.attachments, mention.attachmentSessionId)
      && !conversationBusy && !queued.busy && !canSkip && !sending && !speech.busy && !attachmentsBusy && !mention.invalid && !mention.pending;
  const send = async () => {
    if (!canSend || savedSession.sending) return;
    if (editingQueueItem) {
      const nextPrompt = mention.submissionText.trim();
      const target = editingQueueItem;
      if (nextPrompt === target.item.prompt) {
        cancelQueueEdit();
        return;
      }
      const ok = await queued.update(target.item.id, nextPrompt);
      if (!ok) return;
      setEditingQueueItem(null);
      setDraft(target.previousDraft);
      setEditorVersion(version => version + 1);
      focusComposerAtEnd(target.previousDraft.length);
      return;
    }
    const text = withComposerConnector(mention.submissionText, savedSession.connectorId);
    const fingerprint = JSON.stringify([text, attachmentSession?.sessionId, mention.attachments.map(item => item.attachmentId), knowledge]);
    const messageId = savedSession.beginSend(fingerprint);
    if (!messageId) return;
    followsLatest.current = true;
    setHasNewContent(false);
    try {
      const sent = await workspace.sendMessage(work.id, text, mention.attachments, attachmentSession?.sessionId, knowledge, messageId);
      if (!sent) return;
      savedSession.acceptSend(draft);
      setAttachments([]);
      setAttachmentSession(null);
      void queued.refresh();
    } finally { savedSession.finishSend(); }
  };

  const sendScheduleAction = async (action: ConversationScheduleDraftAction) => {
    if (conversationBusy || queued.busy || work.isActive || savedSession.sending || canSkip) return false;
    const messageId = savedSession.beginSend(JSON.stringify(action));
    if (!messageId) return false;
    followsLatest.current = true;
    setHasNewContent(false);
    try {
      const sent = await workspace.sendMessage(work.id, conversationScheduleDraftActionText(action), [], undefined, undefined, messageId, action);
      if (sent) void queued.refresh();
      return sent;
    } finally { savedSession.finishSend(); }
  };

  const addFile: AddFileToConversation = useCallback(async file => {
    if (!importFileRef.current) throw new Error('附件输入框未就绪，请重试。');
    await importFileRef.current(file);
    requestAnimationFrame(() => speech.inputProps.ref.current?.focus());
  }, [speech.inputProps.ref]);
  useImperativeHandle(addFileRef, () => addFile, [addFile]);

  return (
    <>
        {!beforeMessages && <header className="ent-drawer-head">
          <EmployeeFace employee={workspace.employees.find(item => item.id === work.currentEmployeeId)} name={work.currentEmployeeName} size={onClose ? "xl" : "sm"} variant="portrait" />
          <div className="ent-drawer-id">
            <h2 id="ent-talk-title">和{work.currentEmployeeName}的对话</h2>
            {onClose ? <small title={work.title}>{work.title}</small> : null}
          </div>
          {onClose ? <button type="button" className="ent-icon-btn" onClick={onClose} aria-label="关闭对话">
            <X size={15} aria-hidden />
          </button> : null}
        </header>}

        <div className="ent-drawer-body ent-conversation-body" ref={body} onScroll={() => {
          const node = body.current;
          if (!node) return;
          followsLatest.current = node.scrollHeight - node.scrollTop - node.clientHeight < FOLLOW_THRESHOLD_PX;
          savedSession.scrollTop = node.scrollTop;
          savedSession.followsLatest = followsLatest.current;
          if (followsLatest.current) setHasNewContent(false);
        }}>
          {beforeMessages}
          <div className="ent-talk">
            <FileAttachmentTarget.Provider value={addFile}>
              <ConversationMessages work={work} employees={workspace.employees} scopeKey={workspace.attachmentScopeKey} preparing={preparing} mediaState={mediaState}
                onOpenSchedule={id => workspace.navigate({ name: 'scheduled', taskId: id, view: 'configuration' })}
                onScheduleAction={sendScheduleAction} scheduleActionDisabled={conversationBusy || queued.busy || work.isActive || sending || canSkip} openScriptPanel={openScriptPanel} />
            </FileAttachmentTarget.Provider>
          </div>
        </div>

        <div className="ent-drawer-foot ent-conversation-foot">
          {beforeComposer}
          {hasNewContent ? <button type="button" className="ent-btn sm ent-new-content" onClick={scrollToLatest}>
            <ArrowDown size={14} aria-hidden />有新内容，回到最新
          </button> : null}
          <p className="ent-conversation-status" role="status">
            {isReplying ? <span className="ent-reply-dot" aria-hidden /> : null}{statusText}
          </p>
          {canSkip ? <button type="button" className="ent-btn sm ent-conversation-skip" disabled={queued.busy || conversationBusy || sending} onClick={() => void queued.skip()}><SkipForward size={13} aria-hidden />跳过本轮，继续对话</button> : null}
          {unstarted ? <button type="button" className="ent-btn sm" disabled={queued.busy || conversationBusy} onClick={() => void queued.resume()}>开始执行</button> : null}
          {work.scheduledFollowup && <ScheduledFollowupPrompts draft={draft} rerunDisabled={rerunDisabled || isReplying || queued.queue.paused || work.status === 'paused'}
            filePermission={followupPermission ?? 'unknown'}
            disabled={workspace.busy || queued.busy || sending || speech.busy || speech.compositionActive || canSkip} onSelect={message => {
              setDraft(message);
              setEditorVersion(version => version + 1);
              speech.inputProps.ref.current?.focus();
            }} />}
          <div className={`ent-composer-dock${queued.queue.items.length > 0 || queued.queue.failed ? ' has-queue' : ''}`}>
            <ConversationQueueDock
              queue={queued.queue}
              busy={queued.busy || isSwitching}
              isActive={work.isActive === true || isSwitching}
              workStatus={work.status}
              over={over}
              skipped={skipped}
              blockedRetry={blockedRetry}
              configurationPending={configurationPending}
              conversationBusy={conversationBusy}
              editingId={editingQueueItem?.item.id ?? null}
              onPrioritize={handlePrioritize}
              onEdit={handleEditQueueItem}
              onCancelEdit={cancelQueueEdit}
              onRemove={handleRemoveQueueItem}
              onReorder={queued.reorder}
              onResume={queued.resume}
              onRecover={queued.recover}
              onStopWork={() => void workspace.stopWork(work.id, '用户终止了这项工作')}
            />
            <AttachmentDropZone className="ent-ask" composerId={composerId} disabled={workspace.busy || sending || speech.busy || attachmentsBusy || mention.pending || !attachmentSession}>
          <div className="ent-composer-attachments" ref={setAttachmentListContainer} />
          <FileMentionEditor mention={mention}
            data-composer-id={composerId}
            data-editor-version={editorVersion}
                {...speech.inputProps}
                className="ent-ask-input"
                value={draft}
                placeholder={editingQueueItem ? '修改排队消息内容（回车保存，Esc 取消）' : canSkip ? '队列已暂停，跳过本轮后可发送新消息' : queued.queue.paused ? blockedRetry ? '新消息将排队，当前队列已暂停' : '可继续添加信息，点击继续处理后依次执行' : isReplying ? '补充信息将排队依次处理' : `告诉 ${work.currentEmployeeName} 下一步要做什么`}
                aria-label="给员工的下一句话"
                {...mention.editorAria}
                onChange={event => mention.change(event.currentTarget, (event.nativeEvent as InputEvent).inputType)}
                onCompositionStart={() => { speech.inputProps.onCompositionStart(); mention.compositionStart(); }}
                onCompositionEnd={event => { speech.inputProps.onCompositionEnd(); mention.compositionEnd(event.currentTarget); }}
                onKeyDown={event => {
                  mention.keyDown(event);
                  speech.inputProps.onKeyDown(event);
                  if (event.key === 'Escape' && editingQueueItem) {
                    event.preventDefault();
                    cancelQueueEdit();
                    return;
                  }
                  if (isSubmitEnter(event, speech.isComposing())) { event.preventDefault(); send(); }
                }}
              />
              <FileMentionChips mention={mention} />
              <div className="ent-ask-bar">
                <div className="ent-ask-tools">
                  <AttachmentComposer operationsRef={attachmentOps} visibleAttachments={mention.unreferencedAttachments} addFileRef={importFileRef} connectorId={savedSession.connectorId} onConnectorChange={savedSession.setConnector} key={savedSession.attachmentEpoch} listContainer={attachmentListContainer} target={{ kind: 'compose', composerId }} bindingKey={`${workspace.attachmentScopeKey}:${work.id}`} retainedState={retainedAttachments} disabled={workspace.busy || sending || speech.busy} onChange={setAttachments} onSessionChange={setAttachmentSession} onBusyChange={setAttachmentsBusy} onPasteEdit={onPasteEdit} />
                  <FileMentionPicker mention={mention} />
                  {/* 换人只对对话式工作有意义：流程工作的每一步都各自写了由谁来做，
                      在这里换掉「当前员工」会和步骤上的安排对不上。 */}
                  {work.kind === 'conversation' ? (
                    <ConversationEmployeePicker
                      employees={[generalAssistant(workspace.myEmployees.filter(item => item.availability !== 'unavailable')), ...workspace.myEmployees]}
                      employeeId={work.currentEmployeeId}
                      currentEmployee={workspace.employees.find(item => item.id === work.currentEmployeeId)}
                      currentName={work.currentEmployeeName}
                      label="换一位员工接手"
                      disabled={configurationLocked || switchingEmployee}
                      onChange={employeeId => void workspace.switchEmployee(work.id, employeeId)}
                    />
                  ) : null}
                  <KnowledgeSelector value={knowledge} onChange={setKnowledge} disabled={workspace.busy || sending} scopeKey={workspace.attachmentScopeKey} />
                  {work.kind === 'conversation' ? <ModelSelector models={models} value={work.modelId ?? ''} title={configurationLocked ? '请等待当前回复和排队消息处理完毕后切换模型' : switchingEmployee ? '选择新员工的模型，员工切换完成后生效' : work.modelId || '选择模型'} allowEmpty={false} disabled={configurationLocked || switchingModel} onChange={modelId => { if (switchingEmployee || modelId !== work.modelId) void workspace.switchModel(work.id, modelId); }} /> : null}
                  {modelFeedback}
                </div>
                <div className="ent-ask-actions">
                  {over || (!hasInitialInput && !work.lastRunId && !isReplying && queued.queue.items.length === 0) ? null : (
                    <button type="button" className="ent-ask-stop" disabled={conversationBusy} onClick={() => { void workspace.stopWork(work.id, '用户终止了这项工作'); }}>
                      <StopCircle size={13} aria-hidden />
                      终止
                    </button>
                  )}
                  <ContextUsageIndicator taskId={work.id} scopeKey={workspace.attachmentScopeKey} />
                  <SpeechInputActions speech={speech} disabled={workspace.busy} />
                  <button type="button" className="ent-ask-send" onClick={send} disabled={!canSend} aria-label={editingQueueItem ? '保存修改' : '发送'} title={editingQueueItem ? '保存修改' : undefined}>
                    {editingQueueItem ? <Check size={15} aria-hidden /> : <Send size={15} aria-hidden />}
                  </button>
                </div>
              </div>
          </AttachmentDropZone>
          </div>
        </div>
    </>
  );
}
