import type { NotificationUpdate } from '../src/shared/notification-contracts';
import type { SkillLibraryQuery } from '../src/shared/skill-library';
import type { PlanningRecordChange } from '../src/shared/auto-planning';
import { contextBridge, ipcRenderer, webUtils, type IpcRendererEvent } from 'electron';
import type { ElectronAPI, UpdateState } from '../src/shared/ipc';
import type { KnowledgeRequestInput } from '../src/shared/knowledge-contracts';
import type {
  ArrangementPlanningProgress,
  ClientTask,
  TaskExecutionEvent,
  ToolAuthorizationRequest,
} from '../src/shared/types';
import { ATTACHMENT_MAX_FILE_MIB, attachmentImportLimits, pastedAttachmentFolderPath, skippedAttachmentName } from '../src/shared/attachment-contracts';
import { EVENT_CHANNELS, INVOKE_CHANNELS, SEND_CHANNELS } from './controller/channels';
import { getWindowChromeConfig } from './common/window-layout';
import { windowCloseRequestId } from '../src/shared/window-close';

export type { ElectronAPI } from '../src/shared/ipc';

const runtimePlatform = process.platform === 'darwin' || process.platform === 'win32' || process.platform === 'linux' ? process.platform : 'unknown';
const windowChromeConfig = getWindowChromeConfig(runtimePlatform === 'unknown' ? 'linux' : runtimePlatform);

let windowExpanded = false;
const windowExpansionListeners = new Set<(expanded: boolean) => void>();
ipcRenderer.on(EVENT_CHANNELS.WINDOW_EXPANDED_CHANGED, (_event, expanded: unknown) => {
  if (typeof expanded !== 'boolean' || expanded === windowExpanded) return;
  windowExpanded = expanded;
  for (const listener of windowExpansionListeners) listener(expanded);
});

let bufferedCloseRequest: number | undefined;
const windowCloseListeners = new Set<(requestId: number) => void>();
ipcRenderer.on(EVENT_CHANNELS.WINDOW_CLOSE_REQUESTED, (_event, raw: unknown) => {
  const request = windowCloseRequestId.safeParse(raw);
  if (!request.success) return;
  if (!windowCloseListeners.size) bufferedCloseRequest = request.data;
  for (const listener of windowCloseListeners) listener(request.data);
});

let bufferedNotificationTaskId: string | undefined;
const taskNotificationOpenListeners = new Set<(taskId: string) => void>();
ipcRenderer.on(EVENT_CHANNELS.TASK_NOTIFICATION_OPENED, (_event, raw: unknown) => {
  if (typeof raw !== 'string' || !raw.trim()) return;
  if (!taskNotificationOpenListeners.size) bufferedNotificationTaskId = raw;
  for (const listener of taskNotificationOpenListeners) listener(raw);
});

type PasteTarget = Parameters<ElectronAPI['bindAttachmentPaste']>[0] & { folder?: { id: string; path: string } };
type AttachmentTransferListener = Parameters<ElectronAPI['onAttachmentPaste']>[0];
type AttachmentImportStatus = { status: 'started' | 'completed' | 'failed'; error?: string; skippedEmpty?: string[] };
const pasteTargets = new Map<string, PasteTarget>();
const pasteListeners = new Set<AttachmentTransferListener>();
const pasteDisposers = new Map<string, () => void>();

function localAttachmentPath(file: File): string {
  try { return webUtils.getPathForFile(file); } catch { return ''; }
}

function registerPasteTarget(binding: Parameters<ElectronAPI['bindAttachmentPaste']>[0]): () => void {
  const input: PasteTarget = { ...binding };
  pasteDisposers.get(input.composerId)?.();
  pasteTargets.set(input.composerId, input);
  const notify = (operationId: string, status: AttachmentImportStatus, source: 'paste' | 'drop', text?: string) => {
    for (const callback of pasteListeners) callback({ composerId: input.composerId, sessionId: input.sessionId, operationId, source, text, ...status });
  };
  const handler = (event: Event) => {
    if (!event.isTrusted) return;
    const target = event.target as { closest?: (selector: string) => { getAttribute?: (name: string) => string | null } | null } | null;
    const editable = target as ({ matches?: (selector: string) => boolean; closest?: (selector: string) => { getAttribute?: (name: string) => string | null } | null } | null);
    if (!editable?.matches?.('textarea, input:not([type]), input[type="text"], [contenteditable="true"]')) return;
    const composerId = editable.closest?.('[data-composer-id]')?.getAttribute?.('data-composer-id');
    if (composerId !== input.composerId) return;
    const current = pasteTargets.get(input.composerId);
    if (!current || current.sessionId !== input.sessionId) return;
    if (current.isEnabled?.() === false) return;
    const clipboardData = (event as Event & { clipboardData?: { files?: ArrayLike<unknown>; getData: (type: string) => string } }).clipboardData;
    const files = Array.from(clipboardData?.files ?? []) as Array<{ name: string; type: string; size: number; arrayBuffer: () => Promise<ArrayBuffer> }>;
    const text = clipboardData?.getData('text/plain') || '';
    if (runtimePlatform === 'win32' && current.onFolderPaste) {
      const path = files.length === 0 ? pastedAttachmentFolderPath(text) : undefined;
      current.folder = path ? { id: crypto.randomUUID(), path } : undefined;
      current.onFolderPaste(current.folder?.id ?? null);
    }
    if (!files.length) return;
    const operationId = crypto.randomUUID();
    const editor = target as { selectionStart?: number; selectionEnd?: number } | null;
    const selectionStart = typeof editor?.selectionStart === 'number' ? editor.selectionStart : 0;
    const selectionEnd = typeof editor?.selectionEnd === 'number' ? editor.selectionEnd : selectionStart;
    const editorVersion = Number(target?.closest?.('[data-composer-id]')?.getAttribute?.('data-editor-version') || 0);
    let handledText = false;
    if (text && current.onPasteEdit) {
      try { handledText = current.onPasteEdit({ operationId, composerId: input.composerId, text, selectionStart, selectionEnd, editorVersion }) === true; } catch { return; }
      if (!handledText) return;
    }
    // Preserve the browser's native text insertion for mixed image/text pastes.
    // Attachment-only pastes have no text to preserve and are consumed here.
    if (!text || handledText) event.preventDefault();
    const notifyPaste = (status: AttachmentImportStatus) => notify(operationId, status, 'paste', text || undefined);
    notifyPaste({ status: 'started' });
    const entries = files.map(file => ({ file, path: localAttachmentPath(file as File) }));
    if (entries.length > attachmentImportLimits.maxImportFiles) { notifyPaste({ status: 'failed', error: `一次最多添加 ${attachmentImportLimits.maxImportFiles} 个附件` }); return; }
    void (async () => {
      const paths = entries.flatMap(entry => entry.path ? [entry.path] : []);
      const imageEntries = entries.filter(entry => !entry.path && entry.file.size !== 0);
      const skippedEmpty = entries.filter(entry => !entry.path && entry.file.size === 0).map(entry => skippedAttachmentName(entry.file.name));
      const fail = (result: { error?: { message?: string } }) => notifyPaste({ status: 'failed', error: result.error?.message || '附件导入失败，请联系平台管理员' });
      if (paths.length || imageEntries.length > 1) {
        const result = await ipcRenderer.invoke(INVOKE_CHANNELS.ATTACHMENT_IMPORT_FILES, { sessionId: input.sessionId, operationId, paths,
          ...(imageEntries.length && { additionalImages: imageEntries.length }) });
        if (!result.success) { fail(result); return; }
        if (result.skippedEmpty) skippedEmpty.push(...result.skippedEmpty);
      }
      for (const { file } of imageEntries) {
        if (!file.type.startsWith('image/')) { notifyPaste({ status: 'failed', error: '剪贴板没有提供可读取的附件数据' }); return; }
        if (file.size > attachmentImportLimits.maxFileBytes) { notifyPaste({ status: 'failed', error: `粘贴图片不能超过 ${ATTACHMENT_MAX_FILE_MIB} MiB` }); return; }
        const bytes = new Uint8Array(await file.arrayBuffer());
        const result = await ipcRenderer.invoke(INVOKE_CHANNELS.ATTACHMENT_IMPORT_IMAGE, { sessionId: input.sessionId, operationId, name: file.name || 'pasted-image', type: file.type, bytes });
        if (!result.success) { fail(result); return; }
      }
      notifyPaste({ status: 'completed', ...(skippedEmpty.length && { skippedEmpty }) });
    })().catch(() => notifyPaste({ status: 'failed', error: '附件导入失败，请联系平台管理员' }));
  };
  const handleDrop = (event: Event) => {
    if (!event.isTrusted || input.target.kind !== 'compose') return;
    const files = (event as Event & { dataTransfer?: { files: ArrayLike<File> } }).dataTransfer?.files;
    if (!files?.length) return;
    const target = event.target as { closest?: (selector: string) => { getAttribute: (name: string) => string | null } | null } | null;
    const zone = target?.closest?.('[data-attachment-drop-zone]');
    if (zone?.getAttribute('data-attachment-drop-zone') !== input.composerId) return;
    event.preventDefault();
    if (zone.getAttribute('data-attachment-drop-disabled') !== null || pasteTargets.get(input.composerId) !== input || input.isEnabled?.() === false) return;

    const operationId = crypto.randomUUID();
    const fail = (error = '附件导入失败，请联系平台管理员') => notify(operationId, { status: 'failed', error }, 'drop');
    notify(operationId, { status: 'started' }, 'drop');
    if (files.length > attachmentImportLimits.maxImportFiles) { fail(`一次最多添加 ${attachmentImportLimits.maxImportFiles} 个附件`); return; }
    const paths = Array.from(files, localAttachmentPath);
    if (paths.some(path => !path)) { fail('无法读取拖入的文件，请从本地文件管理器拖入。'); return; }
    // Only this native-drop handler may request original-file bindings; do not expose it through the bridge.
    void ipcRenderer.invoke(INVOKE_CHANNELS.ATTACHMENT_IMPORT_DROP, { sessionId: input.sessionId, composerId: input.composerId, operationId, paths }).then(result => {
      if (!result.success) fail(result.error?.message);
      else notify(operationId, { status: 'completed', ...(result.skippedEmpty && { skippedEmpty: result.skippedEmpty }) }, 'drop');
    }).catch(() => fail());
  };
  const doc = (globalThis as unknown as { document: { addEventListener: (type: string, listener: (event: Event) => void, capture: boolean) => void; removeEventListener: (type: string, listener: (event: Event) => void, capture: boolean) => void } }).document;
  doc.addEventListener('paste', handler, true);
  if (input.target.kind === 'compose') doc.addEventListener('drop', handleDrop, true);
  const dispose = () => {
    doc.removeEventListener('paste', handler, true);
    if (input.target.kind === 'compose') doc.removeEventListener('drop', handleDrop, true);
    if (pasteTargets.get(input.composerId) === input) { pasteTargets.delete(input.composerId); pasteDisposers.delete(input.composerId); }
  };
  pasteDisposers.set(input.composerId, dispose);
  return dispose;
}

const electronAPI = {
  getMultimediaSettings: input => ipcRenderer.invoke(INVOKE_CHANNELS.MULTIMEDIA_GET_SETTINGS, input),
  mediaQuotePreference: input => ipcRenderer.invoke(INVOKE_CHANNELS.MULTIMEDIA_QUOTE_PREFERENCE, input),
  getSkillImportState: () => ipcRenderer.invoke(INVOKE_CHANNELS.SKILL_IMPORT_STATE),
  confirmSkillImportConsent: input => ipcRenderer.invoke(INVOKE_CHANNELS.SKILL_IMPORT_CONSENT, input),
  selectSkillImportRoot: () => ipcRenderer.invoke(INVOKE_CHANNELS.SKILL_IMPORT_SELECT_ROOT),
  removeSkillImportRoot: input => ipcRenderer.invoke(INVOKE_CHANNELS.SKILL_IMPORT_REMOVE_ROOT, input),
  cancelSkillImport: input => ipcRenderer.invoke(INVOKE_CHANNELS.SKILL_IMPORT_CANCEL, input),
  revokeSkillImportDevice: input => ipcRenderer.invoke(INVOKE_CHANNELS.SKILL_IMPORT_REVOKE, input),
  setSkillImportVisible: input => ipcRenderer.invoke(INVOKE_CHANNELS.SKILL_IMPORT_VISIBLE, input),
  onSkillImportStateChanged: callback => {
    const handler = (_event: IpcRendererEvent, state: import('../src/shared/skill-import-contracts').SkillImportStateView) => callback(state);
    ipcRenderer.on(EVENT_CHANNELS.SKILL_IMPORT_STATE_CHANGED, handler);
    return () => ipcRenderer.removeListener(EVENT_CHANNELS.SKILL_IMPORT_STATE_CHANGED, handler);
  },
  submitScheduledCreation: input => ipcRenderer.invoke(INVOKE_CHANNELS.SCHEDULE_SUBMIT_CREATION, input),
  cancelScheduledCreation: input => ipcRenderer.invoke(INVOKE_CHANNELS.SCHEDULE_CANCEL_CREATION, input),
  deleteScheduledCreation: input => ipcRenderer.invoke(INVOKE_CHANNELS.SCHEDULE_DELETE_CREATION, input),
  listScheduledTasks: () => ipcRenderer.invoke(INVOKE_CHANNELS.SCHEDULE_LIST),
  onScheduledCreationsChanged: callback => {
    const handler = () => callback();
    ipcRenderer.on(EVENT_CHANNELS.SCHEDULE_CREATIONS_CHANGED, handler);
    return () => ipcRenderer.removeListener(EVENT_CHANNELS.SCHEDULE_CREATIONS_CHANGED, handler);
  },
  getScheduledWorkSource: taskId => ipcRenderer.invoke(INVOKE_CHANNELS.SCHEDULE_WORK_SOURCE, taskId),
  createScheduledTaskFromWork: input => ipcRenderer.invoke(INVOKE_CHANNELS.SCHEDULE_CREATE_FROM_WORK, input),
  editScheduledTaskFromWork: input => ipcRenderer.invoke(INVOKE_CHANNELS.SCHEDULE_EDIT_FROM_WORK, input),
  interpretScheduleTime: input => ipcRenderer.invoke(INVOKE_CHANNELS.SCHEDULE_INTERPRET_TIME, input),
  createScheduledTask: input => ipcRenderer.invoke(INVOKE_CHANNELS.SCHEDULE_CREATE, input),
  editScheduledTask: input => ipcRenderer.invoke(INVOKE_CHANNELS.SCHEDULE_EDIT, input),
  applyScheduledOutputRequirements: input => ipcRenderer.invoke(INVOKE_CHANNELS.SCHEDULE_APPLY_OUTPUT_REQUIREMENTS, input),
  planScheduledTask: input => ipcRenderer.invoke(INVOKE_CHANNELS.SCHEDULE_PLAN, input),
  confirmScheduledTask: input => ipcRenderer.invoke(INVOKE_CHANNELS.SCHEDULE_CONFIRM, input),
  pauseScheduledTask: input => ipcRenderer.invoke(INVOKE_CHANNELS.SCHEDULE_PAUSE, input),
  deleteScheduledTask: input => ipcRenderer.invoke(INVOKE_CHANNELS.SCHEDULE_DELETE, input),
  checkScheduledRun: id => ipcRenderer.invoke(INVOKE_CHANNELS.SCHEDULE_CHECK, id),
  retryFailedScheduledRun: id => ipcRenderer.invoke(INVOKE_CHANNELS.SCHEDULE_RETRY_FAILED, id),
  runScheduledTaskNow: value => ipcRenderer.invoke(INVOKE_CHANNELS.SCHEDULE_RUN_NOW, value),
  cancelScheduledRun: id => ipcRenderer.invoke(INVOKE_CHANNELS.SCHEDULE_CANCEL, id),
  resumeScheduledTasks: () => ipcRenderer.invoke(INVOKE_CHANNELS.SCHEDULE_RESUME_SCHEDULER),
  requestKnowledge: (input: KnowledgeRequestInput) => ipcRenderer.invoke(INVOKE_CHANNELS.KNOWLEDGE_REQUEST, input),
  downloadKnowledgeDocument: (input: import('../src/shared/knowledge-contracts').KnowledgeDownloadRequest) => ipcRenderer.invoke(INVOKE_CHANNELS.KNOWLEDGE_DOWNLOAD_DOCUMENT, input),
  getConnectorState: (id: import('../src/shared/connectors').ConnectorId) => ipcRenderer.invoke(INVOKE_CHANNELS.CONNECTOR_STATE, id),
  configureWecomChannel: input => ipcRenderer.invoke(INVOKE_CHANNELS.WECOM_CHANNEL_CONFIGURE, input),
  connectConnector: (id: import('../src/shared/connectors').ConnectorId) => ipcRenderer.invoke(INVOKE_CHANNELS.CONNECTOR_CONNECT, id),
  connectQQMail: (credentials: import('../src/shared/connectors').QQMailCredentials) => ipcRenderer.invoke(INVOKE_CHANNELS.CONNECTOR_QQ_MAIL_CONNECT, credentials),
  connectMailAssistant: (credentials: import('../src/shared/mail-assistant').MailAssistantCredentials) => ipcRenderer.invoke(INVOKE_CHANNELS.CONNECTOR_MAIL_ASSISTANT_CONNECT, credentials),
  connectGitHub: (credentials: import('../src/shared/connectors').GitHubCredentials) => ipcRenderer.invoke(INVOKE_CHANNELS.CONNECTOR_GITHUB_CONNECT, credentials),
  connectDatabase: (credentials: import('../src/shared/connectors').DatabaseCredentials) => ipcRenderer.invoke(INVOKE_CHANNELS.CONNECTOR_DATABASE_CONNECT, credentials),
  pickDatabaseFile: () => ipcRenderer.invoke(INVOKE_CHANNELS.CONNECTOR_DATABASE_PICK_FILE),
  connectYutong: (credentials: import('../src/shared/connectors').YutongCredentials) => ipcRenderer.invoke(INVOKE_CHANNELS.CONNECTOR_YUTONG_CONNECT, credentials),
  connectWangdiantong: (credentials: import('../src/shared/connectors').WangdiantongCredentials) => ipcRenderer.invoke(INVOKE_CHANNELS.CONNECTOR_WANGDIANTONG_CONNECT, credentials),
  disconnectConnector: (id: import('../src/shared/connectors').ConnectorId) => ipcRenderer.invoke(INVOKE_CHANNELS.CONNECTOR_DISCONNECT, id),
  resolveDouyinShare: url => ipcRenderer.invoke(INVOKE_CHANNELS.DOUYIN_RESOLVE_SHARE, url),
  getWechatState: () => ipcRenderer.invoke(INVOKE_CHANNELS.WECHAT_STATE),
  configureWechatWorkspace: (taskId: string, enable: boolean) => ipcRenderer.invoke(INVOKE_CHANNELS.WECHAT_WORKSPACE, { taskId, enable }),
  listWechatMedia: (taskId: string) => ipcRenderer.invoke(INVOKE_CHANNELS.WECHAT_MEDIA_LIST, { taskId }),
  saveWechatMedia: (taskId: string, id: string) => ipcRenderer.invoke(INVOKE_CHANNELS.WECHAT_MEDIA_SAVE, { taskId, id }),
  sendWechatMedia: (taskId: string, kind: import('../src/shared/wechat-connector').WechatMediaKind) => ipcRenderer.invoke(INVOKE_CHANNELS.WECHAT_MEDIA_SEND, { taskId, kind }),
  beginWechatScan: (scanId: string) => ipcRenderer.invoke(INVOKE_CHANNELS.WECHAT_BEGIN, { scanId }),
  pollWechatScan: (scanId: string, pin?: string) => ipcRenderer.invoke(INVOKE_CHANNELS.WECHAT_POLL, { scanId, pin }),
  openWechatBackup: (scanId: string) => ipcRenderer.invoke(INVOKE_CHANNELS.WECHAT_BACKUP, { scanId }),
  cancelWechatScan: (scanId: string) => ipcRenderer.invoke(INVOKE_CHANNELS.WECHAT_CANCEL, { scanId }),
  confirmWechatBinding: (scanId: string, modelId: string, allowScannedAccount: true, permissionPreset?: import('../src/shared/wechat-connector').WechatPermissionPreset, allowFullFileAccess?: true) =>
    ipcRenderer.invoke(INVOKE_CHANNELS.WECHAT_CONFIRM, { scanId, modelId, allowScannedAccount, permissionPreset, allowFullFileAccess }),
  disconnectWechat: () => ipcRenderer.invoke(INVOKE_CHANNELS.WECHAT_DISCONNECT),
  cancelKnowledgeRequests: (requestIds: string[]) => ipcRenderer.invoke(INVOKE_CHANNELS.KNOWLEDGE_CANCEL, requestIds),
  getSpeechPermission: () => ipcRenderer.invoke(INVOKE_CHANNELS.SPEECH_PERMISSION),
  openSpeechSystemSettings: () => ipcRenderer.invoke(INVOKE_CHANNELS.SPEECH_OPEN_SYSTEM_SETTINGS),
  setSpeechEnabled: input => ipcRenderer.invoke(INVOKE_CHANNELS.SPEECH_SET_ENABLED, input),
  beginSpeechRecording: input => ipcRenderer.invoke(INVOKE_CHANNELS.SPEECH_BEGIN, input),
  recognizeSpeech: input => ipcRenderer.invoke(INVOKE_CHANNELS.SPEECH_RECOGNIZE, input),
  cancelSpeechRecording: input => ipcRenderer.invoke(INVOKE_CHANNELS.SPEECH_CANCEL, input),
  getTaskVideo: taskId => ipcRenderer.invoke(INVOKE_CHANNELS.VIDEO_GET_TASK, taskId),
  importVideoReferences: taskId => ipcRenderer.invoke(INVOKE_CHANNELS.VIDEO_IMPORT_REFERENCES, taskId),
  importReferenceVideos: input => ipcRenderer.invoke(INVOKE_CHANNELS.VIDEO_IMPORT_VIDEO_REFERENCES, input),
  uploadReferenceVideo: input => ipcRenderer.invoke(INVOKE_CHANNELS.VIDEO_UPLOAD_VIDEO_REFERENCE, input),
  cancelReferenceVideoUpload: input => ipcRenderer.invoke(INVOKE_CHANNELS.VIDEO_CANCEL_REFERENCE_UPLOAD, input),
  removeReferenceVideo: input => ipcRenderer.invoke(INVOKE_CHANNELS.VIDEO_REMOVE_VIDEO_REFERENCE, input),
  getVideoReferences: taskId => ipcRenderer.invoke(INVOKE_CHANNELS.VIDEO_GET_REFERENCES, taskId),
  generateTaskVideo: input => ipcRenderer.invoke(INVOKE_CHANNELS.VIDEO_GENERATE, input),
  previewVideoOutput: input => ipcRenderer.invoke(INVOKE_CHANNELS.VIDEO_PREVIEW, input),
  exportVideoOutput: input => ipcRenderer.invoke(INVOKE_CHANNELS.VIDEO_EXPORT, input),
  resumeVideoTracking: input => ipcRenderer.invoke(INVOKE_CHANNELS.VIDEO_RESUME, input),
  retryVideoSave: input => ipcRenderer.invoke(INVOKE_CHANNELS.VIDEO_RETRY_SAVE, input),
  getUpdateState: () => ipcRenderer.invoke(INVOKE_CHANNELS.UPDATE_GET_STATE),
  checkForUpdate: () => ipcRenderer.invoke(INVOKE_CHANNELS.UPDATE_CHECK),
  downloadUpdate: () => ipcRenderer.invoke(INVOKE_CHANNELS.UPDATE_DOWNLOAD),
  cancelUpdateDownload: () => ipcRenderer.invoke(INVOKE_CHANNELS.UPDATE_CANCEL),
  installUpdate: () => ipcRenderer.invoke(INVOKE_CHANNELS.UPDATE_INSTALL),
  onUpdateStateChanged: callback => {
    const handler = (_event: IpcRendererEvent, state: UpdateState) => callback(state);
    ipcRenderer.on(EVENT_CHANNELS.UPDATE_STATE_CHANGED, handler);
    return () => ipcRenderer.removeListener(EVENT_CHANNELS.UPDATE_STATE_CHANGED, handler);
  },
  listNotifications: query => ipcRenderer.invoke(INVOKE_CHANNELS.NOTIFICATION_LIST, query ?? {}),
  getUnreadNotificationCount: query => ipcRenderer.invoke(INVOKE_CHANNELS.NOTIFICATION_UNREAD_COUNT, query ?? {}),
  markNotificationRead: id => ipcRenderer.invoke(INVOKE_CHANNELS.NOTIFICATION_MARK_READ, id),
  markAllNotificationsRead: query => ipcRenderer.invoke(INVOKE_CHANNELS.NOTIFICATION_MARK_ALL_READ, query ?? {}),
  deleteNotification: id => ipcRenderer.invoke(INVOKE_CHANNELS.NOTIFICATION_DELETE, id),
  clearReadNotifications: query => ipcRenderer.invoke(INVOKE_CHANNELS.NOTIFICATION_CLEAR_READ, query ?? {}),
  openNotificationAction: url => ipcRenderer.invoke(INVOKE_CHANNELS.NOTIFICATION_OPEN_ACTION, url),
  openMarketplace: () => ipcRenderer.invoke(INVOKE_CHANNELS.MARKETPLACE_OPEN),
  onNotificationUpdate: callback => {
    const handler = (_event: IpcRendererEvent, update: NotificationUpdate) => callback(update);
    ipcRenderer.on(EVENT_CHANNELS.NOTIFICATION_UPDATED, handler);
    return () => ipcRenderer.removeListener(EVENT_CHANNELS.NOTIFICATION_UPDATED, handler);
  },
  platform: runtimePlatform,
  windowChrome: { height: windowChromeConfig.contentTop, rightInset: windowChromeConfig.windowsRightInset },
  listSkillLibrary: (input?: SkillLibraryQuery) => ipcRenderer.invoke(INVOKE_CHANNELS.SKILL_LIBRARY_LIST, input),
  rewriteLibrarySkill: input => ipcRenderer.invoke(INVOKE_CHANNELS.SKILL_LIBRARY_REWRITE, input),
  cancelSkillRewrite: input => ipcRenderer.invoke(INVOKE_CHANNELS.SKILL_LIBRARY_CANCEL_REWRITE, input),
  previewLibrarySkill: (input: { capabilityId: string; versionId: string }) => ipcRenderer.invoke(INVOKE_CHANNELS.SKILL_LIBRARY_PREVIEW, input),
  selectSkillVersion: (input: { capabilityId: string; versionId: string }) => ipcRenderer.invoke(INVOKE_CHANNELS.SKILL_LIBRARY_SELECT, input),
  savePersonalSkill: (input: import('../src/shared/skill-library').SaveSkillInput) => ipcRenderer.invoke(INVOKE_CHANNELS.SKILL_LIBRARY_SAVE, input),
  retryPersonalSkillUpload: (input: { capabilityId: string; idempotencyKey: string }) => ipcRenderer.invoke(INVOKE_CHANNELS.SKILL_LIBRARY_RETRY, input),
  deleteLocalSkillCopy: (input: { capabilityId: string; idempotencyKey: string }) => ipcRenderer.invoke(INVOKE_CHANNELS.SKILL_LIBRARY_DELETE_LOCAL, input),
  beginAttachmentImport: input => ipcRenderer.invoke(INVOKE_CHANNELS.ATTACHMENT_BEGIN, input),
  getWechatShareState: input => ipcRenderer.invoke(INVOKE_CHANNELS.WECHAT_SHARE_STATE, input),
  onWechatShareAvailable: callback => {
    const handler = () => callback();
    ipcRenderer.on(EVENT_CHANNELS.WECHAT_SHARE_AVAILABLE, handler);
    return () => ipcRenderer.removeListener(EVENT_CHANNELS.WECHAT_SHARE_AVAILABLE, handler);
  },
  openWechatShare: input => ipcRenderer.invoke(INVOKE_CHANNELS.WECHAT_SHARE_OPEN, input),
  dismissWechatShare: input => ipcRenderer.invoke(INVOKE_CHANNELS.WECHAT_SHARE_DISMISS, input),
  finishWechatShare: input => ipcRenderer.invoke(INVOKE_CHANNELS.WECHAT_SHARE_FINISH, input),
  getWindowsWechatShareStatus: () => ipcRenderer.invoke(INVOKE_CHANNELS.WINDOWS_WECHAT_SHARE_STATUS),
  enableWindowsWechatShare: finishLocalSigning => ipcRenderer.invoke(INVOKE_CHANNELS.WINDOWS_WECHAT_SHARE_ENABLE, finishLocalSigning),
  disableWindowsWechatShare: () => ipcRenderer.invoke(INVOKE_CHANNELS.WINDOWS_WECHAT_SHARE_DISABLE),
  openWindowsWechatShareCertificate: () => ipcRenderer.invoke(INVOKE_CHANNELS.WINDOWS_WECHAT_SHARE_OPEN_CERTIFICATE),
  cancelWindowsWechatShareSigning: () => ipcRenderer.invoke(INVOKE_CHANNELS.WINDOWS_WECHAT_SHARE_CANCEL_SIGNING),
  selectAttachments: input => ipcRenderer.invoke(INVOKE_CHANNELS.ATTACHMENT_SELECT, input),
  previewAttachmentFolder: ({ sessionId, composerId, pasteId }) => {
    const target = pasteTargets.get(composerId);
    if (runtimePlatform !== 'win32' || !target || target.sessionId !== sessionId || target.folder?.id !== pasteId) {
      return Promise.resolve({ success: false });
    }
    return ipcRenderer.invoke(INVOKE_CHANNELS.ATTACHMENT_FOLDER_PREVIEW, { sessionId, path: target.folder.path });
  },
  importAttachmentFolder: input => ipcRenderer.invoke(INVOKE_CHANNELS.ATTACHMENT_FOLDER_IMPORT, input),
  listAttachments: input => ipcRenderer.invoke(INVOKE_CHANNELS.ATTACHMENT_LIST, input),
  removeAttachment: input => ipcRenderer.invoke(INVOKE_CHANNELS.ATTACHMENT_REMOVE, input),
  cancelAttachmentImport: input => ipcRenderer.invoke(INVOKE_CHANNELS.ATTACHMENT_CANCEL, input),
  attachmentStorage: input => ipcRenderer.invoke(INVOKE_CHANNELS.ATTACHMENT_STORAGE, input),
  previewAttachment: input => ipcRenderer.invoke(INVOKE_CHANNELS.ATTACHMENT_PREVIEW, input),
  bindAttachmentPaste: input => registerPasteTarget(input),
  onAttachmentPaste: callback => { pasteListeners.add(callback); return () => pasteListeners.delete(callback); },
  login: credentials => ipcRenderer.invoke(INVOKE_CHANNELS.AUTH_LOGIN, credentials),
  listRememberedAccounts: () => ipcRenderer.invoke(INVOKE_CHANNELS.AUTH_LIST_REMEMBERED_ACCOUNTS),
  getRememberedPassword: email => ipcRenderer.invoke(INVOKE_CHANNELS.AUTH_GET_REMEMBERED_PASSWORD, email),
  revealRememberedPassword: email => ipcRenderer.invoke(INVOKE_CHANNELS.AUTH_REVEAL_REMEMBERED_PASSWORD, email),
  forgetAccount: email => ipcRenderer.invoke(INVOKE_CHANNELS.AUTH_FORGET_ACCOUNT, email),
  openForgotPassword: () => ipcRenderer.invoke(INVOKE_CHANNELS.AUTH_OPEN_FORGOT_PASSWORD),
  logout: () => ipcRenderer.invoke(INVOKE_CHANNELS.AUTH_LOGOUT),
  getSubscriptions: () => ipcRenderer.invoke(INVOKE_CHANNELS.AUTH_GET_INSTANCES),
  getPlatformEmployeeCatalog: () => ipcRenderer.invoke(INVOKE_CHANNELS.AUTH_GET_PLATFORM_EMPLOYEE_CATALOG),
  getEmployeeStatus: () => ipcRenderer.invoke(INVOKE_CHANNELS.AUTH_GET_EMPLOYEE_STATUS),
  getEnabledModels: scope => ipcRenderer.invoke(INVOKE_CHANNELS.AUTH_GET_ENABLED_MODELS, scope),
  getEnterpriseModelConfig: () => ipcRenderer.invoke(INVOKE_CHANNELS.AUTH_GET_ENTERPRISE_MODEL_CONFIG),
  getEnterpriseOrganization: () => ipcRenderer.invoke(INVOKE_CHANNELS.AUTH_GET_ORGANIZATION),
  getClientProfile: () => ipcRenderer.invoke(INVOKE_CHANNELS.PROFILE_GET),
  getAccountProfile: () => ipcRenderer.invoke(INVOKE_CHANNELS.ACCOUNT_GET),
  updateAccountName: input => ipcRenderer.invoke(INVOKE_CHANNELS.ACCOUNT_UPDATE_NAME, input),
  verifyAccountEmail: () => ipcRenderer.invoke(INVOKE_CHANNELS.ACCOUNT_VERIFY_EMAIL),
  changeAccountEmail: input => ipcRenderer.invoke(INVOKE_CHANNELS.ACCOUNT_CHANGE_EMAIL, input),
  changeAccountPassword: input => ipcRenderer.invoke(INVOKE_CHANNELS.ACCOUNT_CHANGE_PASSWORD, input),
  uploadUserAvatar: input => ipcRenderer.invoke(INVOKE_CHANNELS.PROFILE_UPLOAD_AVATAR, input),
  uploadEnterpriseLogo: input => ipcRenderer.invoke(INVOKE_CHANNELS.PROFILE_UPLOAD_ENTERPRISE_LOGO, input),
  createPersonalRecharge: input => ipcRenderer.invoke(INVOKE_CHANNELS.WALLET_CREATE_RECHARGE, input),
  getPersonalRecharge: orderNo => ipcRenderer.invoke(INVOKE_CHANNELS.WALLET_GET_RECHARGE, orderNo),
  reconcilePersonalRecharge: orderNo => ipcRenderer.invoke(INVOKE_CHANNELS.WALLET_RECONCILE_RECHARGE, orderNo),
  getComputeCenterOverview: () => ipcRenderer.invoke(INVOKE_CHANNELS.COMPUTE_CENTER_GET_OVERVIEW),
  getPersonalWalletTransactions: query => ipcRenderer.invoke(INVOKE_CHANNELS.COMPUTE_CENTER_GET_TRANSACTIONS, query),
  getComputeUsageRecords: query => ipcRenderer.invoke(INVOKE_CHANNELS.COMPUTE_CENTER_GET_USAGE_RECORDS, query),
  getComputeUsageBreakdown: days => ipcRenderer.invoke(INVOKE_CHANNELS.COMPUTE_CENTER_GET_BREAKDOWN, { days }),
  getEmployeeSkills: employeeId => ipcRenderer.invoke(INVOKE_CHANNELS.SUBSCRIPTION_GET_SKILLS, employeeId),
  previewSkill: versionId => ipcRenderer.invoke(INVOKE_CHANNELS.SUBSCRIPTION_PREVIEW_SKILL, versionId),
  createTask: data => ipcRenderer.invoke(INVOKE_CHANNELS.TASK_CREATE, data),
  executeTask: taskId => ipcRenderer.invoke(INVOKE_CHANNELS.TASK_EXECUTE, taskId),
  continueTask: input => ipcRenderer.invoke(INVOKE_CHANNELS.TASK_CONTINUE, input),
  conversationQueue: input => ipcRenderer.invoke(INVOKE_CHANNELS.CONVERSATION_QUEUE, input),
  getTaskMessages: taskId => ipcRenderer.invoke(INVOKE_CHANNELS.TASK_GET_MESSAGES, taskId),
  retryTask: input => ipcRenderer.invoke(INVOKE_CHANNELS.TASK_RETRY, input),
  rerunTask: input => ipcRenderer.invoke(INVOKE_CHANNELS.TASK_RERUN, input),
  getArrangementDiscussion: taskId => ipcRenderer.invoke(INVOKE_CHANNELS.ARRANGEMENT_DISCUSSION_GET, taskId),
  sendArrangementDiscussion: input => ipcRenderer.invoke(INVOKE_CHANNELS.ARRANGEMENT_DISCUSSION_SEND, input),
  getTask: taskId => ipcRenderer.invoke(INVOKE_CHANNELS.TASK_GET, taskId),
  getTaskMedia: (taskId, options) => ipcRenderer.invoke(INVOKE_CHANNELS.MEDIA_GET_TASK, options ? { taskId, ...options } : taskId),
  setMediaReferenceSelection: input => ipcRenderer.invoke(INVOKE_CHANNELS.MEDIA_SET_REFERENCE_SELECTION, input),
  importMediaReferences: taskId => ipcRenderer.invoke(INVOKE_CHANNELS.MEDIA_IMPORT_REFERENCES, taskId),
  generateTaskMedia: input => ipcRenderer.invoke(INVOKE_CHANNELS.MEDIA_GENERATE, input),
  previewMediaAsset: input => ipcRenderer.invoke(INVOKE_CHANNELS.MEDIA_PREVIEW, input),
  exportMediaAsset: input => ipcRenderer.invoke(INVOKE_CHANNELS.MEDIA_EXPORT, input),
  retryMediaSave: input => ipcRenderer.invoke(INVOKE_CHANNELS.MEDIA_RETRY_SAVE, input),
  cancelMediaJob: input => ipcRenderer.invoke(INVOKE_CHANNELS.MEDIA_CANCEL, input),
  resumeMediaTracking: input => ipcRenderer.invoke(INVOKE_CHANNELS.MEDIA_RESUME, input),
  redoMediaJob: input => ipcRenderer.invoke(INVOKE_CHANNELS.MEDIA_REDO, input),
  getAllTasks: () => ipcRenderer.invoke(INVOKE_CHANNELS.TASK_GET_ALL),
  listScriptJobs: () => ipcRenderer.invoke(INVOKE_CHANNELS.SCRIPT_JOB_LIST),
  controlScriptJob: input => ipcRenderer.invoke(INVOKE_CHANNELS.SCRIPT_JOB_CONTROL, input),
  onScriptJobsChanged: callback => {
    const handler = () => callback();
    ipcRenderer.on(EVENT_CHANNELS.SCRIPT_JOBS_CHANGED, handler);
    return () => ipcRenderer.removeListener(EVENT_CHANNELS.SCRIPT_JOBS_CHANGED, handler);
  },
  listTaskRuns: taskId => ipcRenderer.invoke(INVOKE_CHANNELS.TASK_LIST_RUNS, taskId),
  getTaskContextUsage: taskId => ipcRenderer.invoke(INVOKE_CHANNELS.TASK_CONTEXT_USAGE, taskId),
  getTaskRun: (taskId, runId) => ipcRenderer.invoke(INVOKE_CHANNELS.TASK_GET_RUN, { taskId, runId }),
  getTaskTimeline: (taskId, runId) => ipcRenderer.invoke(INVOKE_CHANNELS.TASK_GET_TIMELINE, { taskId, runId }),
  pauseTask: taskId => ipcRenderer.invoke(INVOKE_CHANNELS.TASK_PAUSE, taskId),
  cancelTask: (taskId, reason, confirmationToken) => ipcRenderer.invoke(INVOKE_CHANNELS.TASK_CANCEL, { taskId, reason, confirmationToken }),
  deleteTask: taskId => ipcRenderer.invoke(INVOKE_CHANNELS.TASK_DELETE, taskId),
  updateTaskDetails: input => ipcRenderer.invoke(INVOKE_CHANNELS.TASK_UPDATE_DETAILS, input),
  getTaskStats: () => ipcRenderer.invoke(INVOKE_CHANNELS.TASK_GET_STATS),
  selectDirectory: currentPath => ipcRenderer.invoke(INVOKE_CHANNELS.UTIL_SELECT_DIRECTORY, currentPath),
  getDefaultWorkspaceDirectory: () => ipcRenderer.invoke(INVOKE_CHANNELS.WORKSPACE_GET_DEFAULT_DIRECTORY),
  prepareDefaultWorkspaceDirectory: () => ipcRenderer.invoke(INVOKE_CHANNELS.WORKSPACE_PREPARE_DIRECTORY),
  resultArchiveSettings: action => ipcRenderer.invoke(INVOKE_CHANNELS.RESULT_ARCHIVE_SETTINGS, action),
  localMediaSettings: action => ipcRenderer.invoke(INVOKE_CHANNELS.LOCAL_MEDIA_SETTINGS, action),
  fileStorage: input => ipcRenderer.invoke(INVOKE_CHANNELS.FILE_STORAGE, input),
  selectDefaultWorkspaceDirectory: () => ipcRenderer.invoke(INVOKE_CHANNELS.WORKSPACE_SELECT_DEFAULT_DIRECTORY),
  clearDefaultWorkspaceDirectory: () => ipcRenderer.invoke(INVOKE_CHANNELS.WORKSPACE_CLEAR_DEFAULT_DIRECTORY),
  setWindowTheme: theme => ipcRenderer.invoke(INVOKE_CHANNELS.WINDOW_SET_THEME, theme),
  reportRenderFailure: kind => ipcRenderer.invoke(INVOKE_CHANNELS.WINDOW_RENDER_FAILURE, kind),
  windowClose: command => ipcRenderer.invoke(INVOKE_CHANNELS.WINDOW_CLOSE, command),
  pasteIntoFocusedEditor: () => ipcRenderer.invoke(INVOKE_CHANNELS.WINDOW_PASTE_INTO_FOCUSED_EDITOR),
  onWindowCloseRequested: callback => {
    windowCloseListeners.add(callback);
    const requestId = bufferedCloseRequest;
    bufferedCloseRequest = undefined;
    if (requestId !== undefined) callback(requestId);
    return () => { windowCloseListeners.delete(callback); };
  },
  onWindowExpandedChanged: callback => {
    windowExpansionListeners.add(callback);
    callback(windowExpanded);
    return () => { windowExpansionListeners.delete(callback); };
  },
  onPiEvent: callback => {
    const handler = (_event: IpcRendererEvent, data: TaskExecutionEvent) => callback(data);
    ipcRenderer.on(EVENT_CHANNELS.PI_EVENT, handler);
    return () => ipcRenderer.removeListener(EVENT_CHANNELS.PI_EVENT, handler);
  },
  onToolApprovalRequest: callback => {
    const handler = (_event: IpcRendererEvent, request: ToolAuthorizationRequest) => callback(request);
    ipcRenderer.on(EVENT_CHANNELS.TOOL_APPROVAL_REQUEST, handler);
    return () => ipcRenderer.removeListener(EVENT_CHANNELS.TOOL_APPROVAL_REQUEST, handler);
  },
  browserWorkspaceCommand: input => ipcRenderer.invoke(INVOKE_CHANNELS.BROWSER_WORKSPACE_COMMAND, input),
  browserWorkspaceViewport: input => ipcRenderer.send(SEND_CHANNELS.BROWSER_WORKSPACE_VIEWPORT, input),
  onBrowserWorkspaceChanged: callback => {
    const handler = (_event: IpcRendererEvent, taskId: unknown) => { if (typeof taskId === 'string') callback(taskId); };
    ipcRenderer.on(EVENT_CHANNELS.BROWSER_WORKSPACE_CHANGED, handler);
    return () => ipcRenderer.removeListener(EVENT_CHANNELS.BROWSER_WORKSPACE_CHANGED, handler);
  },
  onTaskUpdated: callback => {
    const handler = (_event: IpcRendererEvent, task: ClientTask) => callback(task);
    ipcRenderer.on(EVENT_CHANNELS.TASK_UPDATED, handler);
    return () => ipcRenderer.removeListener(EVENT_CHANNELS.TASK_UPDATED, handler);
  },
  onTaskListUpdated: callback => {
    const handler = (_event: IpcRendererEvent, tasks: ClientTask[]) => callback(tasks);
    ipcRenderer.on(EVENT_CHANNELS.TASK_LIST_UPDATED, handler);
    return () => ipcRenderer.removeListener(EVENT_CHANNELS.TASK_LIST_UPDATED, handler);
  },
  onTaskNotificationOpened: callback => {
    taskNotificationOpenListeners.add(callback);
    const taskId = bufferedNotificationTaskId;
    bufferedNotificationTaskId = undefined;
    if (taskId !== undefined) callback(taskId);
    return () => { taskNotificationOpenListeners.delete(callback); };
  },
  onAuthenticationRequired: callback => {
    const handler = () => callback();
    ipcRenderer.on(EVENT_CHANNELS.AUTH_REQUIRED, handler);
    return () => ipcRenderer.removeListener(EVENT_CHANNELS.AUTH_REQUIRED, handler);
  },
  onArrangementPlanningEvent: callback => {
    const handler = (_event: IpcRendererEvent, data: ArrangementPlanningProgress) => callback(data);
    ipcRenderer.on(EVENT_CHANNELS.ARRANGEMENT_PLANNING_EVENT, handler);
    return () => ipcRenderer.removeListener(EVENT_CHANNELS.ARRANGEMENT_PLANNING_EVENT, handler);
  },
  sendToolApprovalResponse: response => ipcRenderer.send(SEND_CHANNELS.TOOL_APPROVAL_RESPONSE, response),
  createConversation: data => ipcRenderer.invoke(INVOKE_CHANNELS.CONVERSATION_CREATE, data),
  switchConversationEmployee: data => ipcRenderer.invoke(INVOKE_CHANNELS.TASK_SWITCH_EMPLOYEE, data),
  switchConversationModel: data => ipcRenderer.invoke(INVOKE_CHANNELS.TASK_SWITCH_MODEL, data),
  getArrangementContext: () => ipcRenderer.invoke(INVOKE_CHANNELS.ARRANGE_GET_CONTEXT),
  getArrangementPlan: taskId => ipcRenderer.invoke(INVOKE_CHANNELS.ARRANGE_GET_PLAN, taskId),
  getArrangementExecution: taskId => ipcRenderer.invoke(INVOKE_CHANNELS.ARRANGE_GET_EXECUTION, taskId),
  exportWorkDiagnostic: input => ipcRenderer.invoke(INVOKE_CHANNELS.WORK_EXPORT_DIAGNOSTIC, input),
  previewArrangementDocument: input => ipcRenderer.invoke(INVOKE_CHANNELS.ARRANGE_PREVIEW_DOCUMENT, input),
  saveWordCopy: input => ipcRenderer.invoke(INVOKE_CHANNELS.WORK_SAVE_WORD_COPY, input),
  previewResultFile: input => ipcRenderer.invoke(INVOKE_CHANNELS.RESULT_FILE_PREVIEW, input),
  requestCadPreviewTool: input => ipcRenderer.invoke(INVOKE_CHANNELS.RESULT_FILE_CAD_TOOL, input),
  releaseResultFilePreview: input => ipcRenderer.invoke(INVOKE_CHANNELS.RESULT_FILE_RELEASE, input),
  revealResultFile: input => ipcRenderer.invoke(INVOKE_CHANNELS.RESULT_FILE_REVEAL, input),
  getResultFileSaveStatus: input => ipcRenderer.invoke(INVOKE_CHANNELS.RESULT_FILE_SAVE_STATUS, input),
  runResultFileAction: input => ipcRenderer.invoke(INVOKE_CHANNELS.RESULT_FILE_ACTION, input),
  openWorkDeliverable: input => ipcRenderer.invoke(INVOKE_CHANNELS.WORK_OPEN_DELIVERABLE, input),
  confirmArrangementNodes: input => ipcRenderer.invoke(INVOKE_CHANNELS.ARRANGE_CONFIRM_NODES, input),
  listArrangementDrafts: () => ipcRenderer.invoke(INVOKE_CHANNELS.ARRANGE_LIST_DRAFTS),
  listPlanningRecords: () => ipcRenderer.invoke(INVOKE_CHANNELS.ARRANGE_LIST_PLANNING_RECORDS),
  getPlanningRecord: draftId => ipcRenderer.invoke(INVOKE_CHANNELS.ARRANGE_GET_PLANNING_RECORD, draftId),
  createAndPlanArrangement: input => ipcRenderer.invoke(INVOKE_CHANNELS.ARRANGE_CREATE_AND_PLAN, input),
  onPlanningRecordChanged: callback => {
    const handler = (_event: IpcRendererEvent, change: PlanningRecordChange) => callback(change);
    ipcRenderer.on(EVENT_CHANNELS.ARRANGEMENT_RECORD_CHANGED, handler);
    return () => ipcRenderer.removeListener(EVENT_CHANNELS.ARRANGEMENT_RECORD_CHANGED, handler);
  },
  createArrangementDraft: input => ipcRenderer.invoke(INVOKE_CHANNELS.ARRANGE_CREATE_DRAFT, input),
  getArrangementDraft: draftId => ipcRenderer.invoke(INVOKE_CHANNELS.ARRANGE_GET_DRAFT, draftId),
  updateArrangementExecutionSettings: input => ipcRenderer.invoke(INVOKE_CHANNELS.ARRANGE_UPDATE_EXECUTION_SETTINGS, input),
  updateArrangementInputs: input => ipcRenderer.invoke(INVOKE_CHANNELS.ARRANGE_UPDATE_INPUTS, input),
  deleteArrangementDraft: draftId => ipcRenderer.invoke(INVOKE_CHANNELS.ARRANGE_DELETE_DRAFT, draftId),
  validateArrangementDraft: draftId => ipcRenderer.invoke(INVOKE_CHANNELS.ARRANGE_VALIDATE_DRAFT, draftId),
  preflightArrangementDraft: input => ipcRenderer.invoke(INVOKE_CHANNELS.ARRANGE_PREFLIGHT_DRAFT, input),
  confirmArrangementDraft: input => ipcRenderer.invoke(INVOKE_CHANNELS.ARRANGE_CONFIRM_DRAFT, input),
  confirmAndStartArrangement: input => ipcRenderer.invoke(INVOKE_CHANNELS.ARRANGE_CONFIRM_AND_START, input),
  planArrangementDraft: input => ipcRenderer.invoke(INVOKE_CHANNELS.ARRANGE_PLAN_DRAFT, input),
  cancelArrangementPlanning: input => ipcRenderer.invoke(INVOKE_CHANNELS.ARRANGE_CANCEL_PLAN, input),
  requestEmployeeAccess: input => ipcRenderer.invoke(INVOKE_CHANNELS.ARRANGE_REQUEST_EMPLOYEE_ACCESS, input),
  getEmployeeAccessRequest: input => ipcRenderer.invoke(INVOKE_CHANNELS.ARRANGE_GET_EMPLOYEE_ACCESS_REQUEST, input),
  requestReplacementEmployeeAccess: input => ipcRenderer.invoke(INVOKE_CHANNELS.ARRANGE_REQUEST_REPLACEMENT_ACCESS, input),
  refreshReplacementEmployeeAccess: input => ipcRenderer.invoke(INVOKE_CHANNELS.ARRANGE_REFRESH_REPLACEMENT_ACCESS, input),
} satisfies ElectronAPI;

contextBridge.exposeInMainWorld('electronAPI', electronAPI);
