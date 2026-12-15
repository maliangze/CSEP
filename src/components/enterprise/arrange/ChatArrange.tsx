/**
 * 会话模式：像传统桌面端聊天输入框一样，把员工选择和发送动作收进底部工具栏。
 * 页面主体保持安静，不用额外说明文字占据首屏。
 */

import { ArrowUp, MessageSquare } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { isSubmitEnter } from '../../../shared/composer-shortcut';
import type { SiliconEmployee } from '../../../features/enterprise/types';
import type { RunSettings } from '../../../features/enterprise/run-settings';
import { RunSettingsBar, RunSettingsDirectory } from './RunSettingsDrawer';
import { PromptExamples } from './PromptExamples';
import { ConversationEmployeePicker } from '../ConversationEmployeePicker';
import { useSpeechInput } from '../../../features/speech/use-speech-input';
import { SpeechInputActions } from '../../speech/SpeechInputActions';
import { AttachmentComposer, type AttachmentComposerOperations } from '../attachments/AttachmentComposer';
import { AttachmentDropZone } from '../attachments/AttachmentDropZone';
import { FileMentionChips, FileMentionPicker, useFileMention } from '../attachments/FileMentionPicker';
import { FileMentionEditor } from '../attachments/FileMentionEditor';
import type { AttachmentImportSession, AttachmentView } from '../../../shared/attachment-contracts';
import { KnowledgeSelector } from '../KnowledgeSelector';
import type { ConnectorId } from '../../../shared/connectors';
import { withComposerConnector } from '../../../features/enterprise/composer-connectors';
import { hasConversationInput } from '../../../features/enterprise/conversation-input';
import type { ResultFileRequest } from '../../../shared/result-files';
import { useOperationFeedback } from '../../feedback/use-operation-feedback';
import { ScheduledFollowupPrompts } from '../scheduled/ScheduledFollowupPrompts';

interface Props {
  employees: SiliconEmployee[];
  busy: boolean;
  employeeId: string;
  onEmployeeChange: (employeeId: string) => void;
  onStart: (employeeId: string, text: string, attachments: AttachmentView[], session: AttachmentImportSession | null) => void;
  settings: RunSettings;
  models: string[];
  onSettingsChange: (patch: Partial<RunSettings>) => void;
  onChooseFolder: (currentPath?: string) => Promise<string | null>;
  attachmentBindingKey?: string;
  resultFiles?: readonly { name: string; file: ResultFileRequest }[];
}

export function ChatArrange({ employees, busy, employeeId, onEmployeeChange, onStart, settings, models, onSettingsChange, onChooseFolder, attachmentBindingKey, resultFiles }: Props) {
  const [text, setText] = useState('');
  const [connectorId, setConnectorId] = useState<ConnectorId>();
  const [submitted, setSubmitted] = useState(false);
  const [attachments, setAttachments] = useState<AttachmentView[]>([]);
  const [attachmentSession, setAttachmentSession] = useState<AttachmentImportSession | null>(null);
  const [attachmentsBusy, setAttachmentsBusy] = useState(false);
  const [attachmentListContainer, setAttachmentListContainer] = useState<HTMLDivElement | null>(null);
  const [editorVersion, setEditorVersion] = useState(0);
  const composerId = useRef(`chat-${crypto.randomUUID()}`);
  const speech = useSpeechInput({ contextKey: `chat:${employeeId}`, value: text, onChange: setText, disabled: busy });
  const input = speech.inputProps.ref;
  const attachmentOps = useRef<AttachmentComposerOperations>(null);
  const [initialFiles] = useState(resultFiles);
  const nextResult = useRef(0);
  const importingResults = useRef(false);
  const [resultsReady, setResultsReady] = useState(!initialFiles?.length);
  const [resultError, setResultError] = useState<string | null>(null);
  const [attachmentAttempt, setAttachmentAttempt] = useState(0);
  const { capture } = useOperationFeedback(`${attachmentBindingKey}:${composerId.current}`);
  useEffect(() => {
    const operations = attachmentOps.current;
    if (!initialFiles || !operations || !attachmentSession || busy || speech.busy || attachmentsBusy || importingResults.current || resultsReady || resultError) return;
    const notice = capture();
    importingResults.current = true;
    void (async () => {
      try {
        for (const item of initialFiles.slice(nextResult.current)) {
          try {
            const added = await operations.addFile(item.file);
            if (!notice.isCurrent() || !added) return;
            nextResult.current++;
          } catch (error) {
            if (notice.isCurrent()) setResultError(`${item.name}：${error instanceof Error ? error.message : '无法添加附件，请重试。'}`);
            return;
          }
        }
        if (notice.isCurrent()) setResultsReady(true);
      } finally {
        importingResults.current = false;
      }
    })();
  }, [attachmentSession, attachmentsBusy, busy, capture, initialFiles, resultError, resultsReady, speech.busy]);
  const waitingForResults = !resultsReady && !resultError;
  const retryResults = () => {
    if (!attachmentSession) setAttachmentAttempt(value => value + 1);
    setResultError(null);
  };
  const mention = useFileMention({ input, text, update: value => { setText(value); setEditorVersion(version => version + 1); }, attachments, attachmentSessionId: attachmentSession?.sessionId, operations: attachmentOps, disabled: busy || speech.busy || attachmentsBusy });
  const employee = employees.find(item => item.id === employeeId);
  const canSend = Boolean(employee && models.includes(settings.modelId)) && !busy && !speech.busy && !attachmentsBusy && !waitingForResults
    && (!initialFiles || Boolean(mention.submissionText.trim()))
    && !mention.invalid && !mention.pending && hasConversationInput(mention.submissionText, mention.attachments, mention.attachmentSessionId);
  const onPasteEdit = useCallback(({ text: pasted, selectionStart, selectionEnd, editorVersion: pastedVersion }: { text: string; selectionStart: number; selectionEnd: number; editorVersion: number }) => {
    if (pastedVersion !== editorVersion) return false;
    setText(current => `${current.slice(0, selectionStart)}${pasted}${current.slice(selectionEnd)}`);
    setEditorVersion(version => version + 1);
    return true;
  }, [editorVersion]);
  const start = () => {
    if (canSend) {
      setSubmitted(true);
      onStart(employeeId, withComposerConnector(mention.submissionText, connectorId), mention.attachments, attachmentSession);
    }
  };

  return (
    <section className="ent-arr-chat">
      {!initialFiles && !submitted && !text && !busy ? (
        <div className="ent-arr-empty-state">
          <span className="ent-arr-empty-icon" aria-hidden="true"><MessageSquare size={24} strokeWidth={1.8} /></span>
          <p>开始一段对话</p>
          <PromptExamples mode="conversation" disabled={speech.busy} inputRef={input} onSelect={prompt => { setText(prompt); setEditorVersion(version => version + 1); }} />
        </div>
      ) : null}
      {!initialFiles && <RunSettingsDirectory settings={settings} onChange={onSettingsChange} onChooseFolder={onChooseFolder} confirmOnStart disabled={busy} />}
      {initialFiles && <ScheduledFollowupPrompts draft={text} disabled={busy || speech.busy || speech.isComposing()} onSelect={message => {
        setText(message);
        setEditorVersion(version => version + 1);
        input.current?.focus();
      }} />}
      <AttachmentDropZone className="ent-chat-ask" composerId={composerId.current} disabled={busy || speech.busy || attachmentsBusy || mention.pending || !attachmentSession}>
        <div className="ent-composer-attachments" ref={setAttachmentListContainer} />
        {waitingForResults && <p className="ent-hint" role="status">正在添加本次产物…</p>}
        {resultError && <div className="ent-hint" role="alert">{resultError} <button type="button" className="ent-btn sm" onClick={retryResults} disabled={busy || attachmentsBusy}>重试添加</button></div>}
        <FileMentionEditor mention={mention}
          data-composer-id={composerId.current}
          data-editor-version={editorVersion}
          {...speech.inputProps}
          className="ent-chat-input"
          value={text}
          placeholder={initialFiles ? '说说你想怎么调整本次产物' : '随心输入'}
          aria-label={initialFiles ? '对本次产物的修改意见' : '工作目标'}
          {...mention.editorAria}
          onChange={event => mention.change(event.currentTarget, (event.nativeEvent as InputEvent).inputType)}
          onCompositionStart={() => { speech.inputProps.onCompositionStart(); mention.compositionStart(); }}
          onCompositionEnd={event => { speech.inputProps.onCompositionEnd(); mention.compositionEnd(event.currentTarget); }}
          onKeyDown={event => {
            mention.keyDown(event);
            speech.inputProps.onKeyDown(event);
            if (isSubmitEnter(event, speech.isComposing())) {
              event.preventDefault();
              start();
            }
          }}
        />
        <FileMentionChips mention={mention} />
        <div className="ent-chat-askbar">
          <AttachmentComposer key={attachmentAttempt} conversationXlsx compactList={Boolean(initialFiles)} operationsRef={attachmentOps} visibleAttachments={mention.unreferencedAttachments} connectorId={connectorId} onConnectorChange={setConnectorId} listContainer={attachmentListContainer} target={{ kind: 'compose', composerId: composerId.current }} bindingKey={initialFiles ? attachmentBindingKey : `${attachmentBindingKey}:${employeeId}`} disabled={busy || speech.busy} onChange={setAttachments} onSessionChange={setAttachmentSession} onBusyChange={setAttachmentsBusy} onPasteEdit={onPasteEdit}
            onError={waitingForResults && !attachmentSession ? setResultError : undefined} />
          <FileMentionPicker mention={mention} />
          <ConversationEmployeePicker employees={employees} employeeId={employeeId} onChange={onEmployeeChange} onChoose={() => input.current?.focus()} />
          <KnowledgeSelector value={settings.knowledge} onChange={knowledge => onSettingsChange({ knowledge })} disabled={busy} scopeKey={attachmentBindingKey} />
          <RunSettingsBar
            settings={settings}
            models={models}
            conversation
            onChange={onSettingsChange}
          />
          <span className="ent-arr-gap" />
          <SpeechInputActions speech={speech} disabled={busy} />
          <button type="button" className="ent-chat-send" aria-label={initialFiles ? '发送' : '开始工作'} disabled={!canSend} onClick={start}>
            <ArrowUp size={17} aria-hidden />
          </button>
        </div>
      </AttachmentDropZone>
    </section>
  );
}
