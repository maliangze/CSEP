/** 会话显示对话，编排显示实时节点消息；结果和工作信息按需查看。 */

import {
  AlertTriangle, CheckCircle2, ChevronDown, Cloud, Copy, ExternalLink, FileOutput, History, Inbox, Info, LoaderCircle, MessageCircle,
  PanelRight, RotateCcw, Sparkles, StopCircle, Trash2, X, XCircle,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Empty, StepStateChip } from '../../components/enterprise/atoms';
import { EmployeeFace } from '../../components/enterprise/EmployeeFace';
import { ArrangementTranscript } from '../../components/enterprise/arrange/ArrangementTranscript';
import { WorkConversation } from '../../components/enterprise/WorkTalkDrawer';
import { WorkScriptJobs } from '../../components/enterprise/WorkScriptJobs';
import { ArrangementDiscussion } from '../../components/enterprise/arrange/ArrangementDiscussion'
import { WechatConversationAttachments } from '../../components/enterprise/WechatConversationAttachments';
import { InlineFileApproval } from '../../components/enterprise/InlineFileApproval';
import { BrowserWorkspacePanel, useBrowserWorkspace } from '../../components/enterprise/BrowserWorkspace';
import { IconHint } from '../../components/enterprise/IconHint';
import { WorkStatusIcon, WorkTypeTag } from '../../components/enterprise/WorkIndicators';
import { WorkSkills } from '../../components/enterprise/WorkSkills';
import { MediaArtifactsPanel, type MediaArtifactsSummary } from '../../components/workspace/MediaArtifactsPanel';
import { mediaRetryNotice, type MediaRetryState } from '../../shared/media-retry';
import { cloudDocumentResultSchema } from '../../shared/cloud-document-result';
import { ArrangementMediaPanel, savedArrangementImages } from '../../components/workspace/ArrangementMediaPanel';
import { ResultFileCard } from '../../components/workspace/ResultFileCard';
import { FileAttachmentTarget, type AddFileToConversation } from '../../components/workspace/file-menu-actions';
import { FileMentionChips, FileMentionPicker } from '../../components/enterprise/attachments/FileMentionPicker';
import { FileMentionEditor } from '../../components/enterprise/attachments/FileMentionEditor';
import { useTextReferenceComposer } from '../../components/enterprise/attachments/use-text-reference-composer';
import { useOperationFeedback } from '../../components/feedback/use-operation-feedback';
import { useScheduledTasks } from '../../features/enterprise/use-scheduled-tasks';
import { ScheduledFollowupComposer } from '../../components/enterprise/scheduled/ScheduledFollowupComposer';
import { ScheduledFollowupSource } from '../../components/enterprise/scheduled/ScheduledResultFollowup';
import { ScheduledRunTimepoints } from '../../components/enterprise/scheduled/ScheduledRunTimepoints';
import { ScheduledTaskConfiguration } from '../../components/enterprise/scheduled/ScheduledTaskConfiguration';
import { scheduledFollowupConversation, scheduledFollowupFilePermission, scheduledHistoryRoute, scheduledNotice, scheduledResultFiles, scheduledRunPresentation, scheduledTaskRuns, scheduleTime, TERMINAL_RUNS } from '../../features/enterprise/scheduled-task-model';
import type { ScheduledOccurrence } from '../../shared/scheduled-tasks';
import type { EnterpriseWorkspace } from '../../features/enterprise/useEnterpriseWorkspace';
import type { SiliconEmployee, WorkActivity, WorkItem } from '../../features/enterprise/types';
import { currentWorkOperation, processActivityLabel } from '../../features/enterprise/work-process';
import { clockTime, dayTimeText, durationText } from '../../features/enterprise/vocabulary';
import { generalAssistant, GENERAL_ASSISTANT_ID } from '../../features/enterprise/general-assistant';
import '../../styles/work-detail.css';

const scheduledDetailTabs = [
  { id: 'runs', label: '运行记录' },
  { id: 'configuration', label: '任务配置' },
] as const;

interface Props {
  workspace: EnterpriseWorkspace;
  workId: string;
}

export function WorkDetailPage({ workspace, workId }: Props) {
  const work = workspace.works.find(item => item.id === workId);
  if (!work) {
    return (
      <div className="ent-page">
        <Empty title="找不到这项工作">它可能已经被删除。你可以在工作记录里查看其他工作。</Empty>
      </div>
    );
  }
  if (work.workType.state !== 'resolved') {
    const loading = work.workType.state === 'loading';
    return <div className="ent-page ent-wk-type-state" role={loading ? 'status' : 'alert'}>
      <h1>{work.title}</h1>
      <p>{loading ? '正在读取工作类型…' : '暂时无法读取工作类型，请重试。'}</p>
      {!loading ? <button type="button" className="ent-btn sm" onClick={workspace.retryWorkTypes}>重新读取工作类型</button> : null}
    </div>;
  }
  // 仅在权威分类已解析后显示该类型的操作；切换工作重置面板。
  return <Detail key={`${workspace.attachmentScopeKey}:${work.id}`} work={work} workspace={workspace} />;
}

/** 抬头右边和抽屉之间共用的一个状态：现在拉开的是哪个抽屉。 */
type Panel = 'results' | 'process' | 'skills' | 'info' | null;

function Detail({ work, workspace }: { work: WorkItem; workspace: EnterpriseWorkspace }) {
  const isConversation = work.kind === 'conversation';
  const team = useTeam(work, workspace);
  const origin = work.scheduledOrigin;
  const schedule = useScheduledTasks(undefined, workspace.attachmentScopeKey, !!(origin || work.scheduledFollowup));
  const scheduledRun = origin ? schedule.data?.occurrences.find(item => item.id === origin.occurrenceId && item.definitionId === origin.definitionId && item.taskId === work.id) : undefined;
  const scheduledPresentation = scheduledRun && scheduledRunPresentation(scheduledRun);
  const linkedConversation = origin && (!scheduledRun || scheduledRun.status === 'completed')
    ? scheduledFollowupConversation(work, workspace.works) : undefined;
  const followup = linkedConversation?.workType.state === 'resolved' && linkedConversation.workType.kind === 'conversation'
    ? linkedConversation : undefined;
  const followupFiles = scheduledRun?.status === 'completed' ? scheduledResultFiles(work) : [];
  const canDiscussResult = Boolean(linkedConversation || scheduledRun?.status === 'completed');
  const linkedId = origin?.definitionId ?? work.scheduledFollowup?.definitionId;
  const definition = schedule.data?.definitions.find(item => item.id === linkedId);
  const rerunDisabled = !definition || definition.deleted;
  const conversationWork = isConversation ? work : followup;
  const source = conversationWork?.scheduledFollowup ?? (origin && { ...origin, taskId: work.id });
  const followupPermission = source && schedule.data ? scheduledFollowupFilePermission(source, schedule.data.occurrences, schedule.data.definitions) : undefined;
  const scheduledStatus = !origin ? undefined : scheduledRun?.status === 'running' && !work.isActive && work.status === 'completed'
    ? '正在结束任务' : scheduledPresentation ? scheduledPresentation.label
    : schedule.error || !schedule.loading ? '暂时无法读取本次定时执行记录' : '正在读取本次定时执行记录';
  const [conversationSkipped, setConversationSkipped] = useState(false);
  const [conversationSwitching, setConversationSwitching] = useState(false);
  const finished = origin ? scheduledRun?.status === 'completed' : work.status === 'completed';
  const headingStatus = scheduledPresentation?.tone === 'failed' || scheduledRun?.status === 'timed_out' ? 'failed'
    : scheduledRun?.status === 'cancelled' ? 'paused'
    : scheduledRun?.status === 'blocked' ? 'waiting-user'
    : origin && finished ? 'completed'
    : origin && work.status === 'completed' ? scheduledRun?.status === 'running' ? 'running' : 'waiting-user'
    : isConversation && conversationSwitching && work.status === 'paused' ? 'running'
    : work.status;
  const scheduledIssue = (scheduledRun && scheduledNotice(scheduledRun)) || (!finished && origin && work.status === 'failed' ? work.stopReason || work.nextUserAction || '执行失败' : undefined);
  const scheduledWarning = finished && !!scheduledIssue;
  const openScheduledHistory = origin ? () => {
    workspace.navigate(scheduledHistoryRoute(origin));
  } : undefined;
  /** 这项工作已经不会自己往前走了。耗时、结束时间、能不能终止都按它算。 */
  const over = origin ? !!scheduledRun && TERMINAL_RUNS.has(scheduledRun.status)
    : !(isConversation && conversationSwitching) && (finished || work.status === 'paused' || work.status === 'failed');
  const scheduledExecutionClosed = !!origin && (over || (!work.isActive &&
    (work.status === 'paused' || work.status === 'failed' || work.status === 'completed')));
  const displayWork = useMemo<WorkItem>(() => scheduledExecutionClosed ? {
    ...work, isActive: false,
    steps: work.steps.map(step => step.state === 'waiting-user' || step.state === 'waiting-employee' || step.state === 'running'
      ? { ...step, state: 'interrupted' } : step),
  } : work, [scheduledExecutionClosed, work]);
  const percent = Math.round(work.progress);
  const runStartedAt = displayWork.isActive
    ? work.currentRunStartedAt ?? null
    : over ? work.lastRunId ? work.lastRunStartedAt ?? null : work.lastRunStartedAt ?? work.startedAt
      : isConversation && conversationSwitching ? work.lastRunStartedAt ?? work.startedAt : null;
  const runEndedAt = origin ? scheduledRun?.finishedAt ?? null : work.lastRunEndedAt ?? work.completedAt;
  const mediaPhase = work.kind === 'flow' && !scheduledExecutionClosed ? work.arrangementExecution?.media?.find(item => !['ready', 'blocked'].includes(item.phase))?.phase ?? null : null;
  const mediaPhaseLabel = mediaPhase === 'preparing' ? '正在准备媒体请求' : mediaPhase === 'awaiting-approval' ? '等待确认媒体请求' : mediaPhase === 'submitted' ? '媒体已提交，等待供应商' : mediaPhase === 'tracking' ? '供应商正在生成媒体' : mediaPhase === 'saving' ? '正在下载并保存媒体' : mediaPhase === 'materializing' ? '正在整理媒体交付结果' : null;
  const [panel, setPanel] = useState<Panel>(null);
  const [historyOpen, setHistoryOpen] = useState(() => typeof window !== 'undefined' && window.innerWidth >= 1180);
  const [scheduledTab, setScheduledTab] = useState<(typeof scheduledDetailTabs)[number]['id']>('runs');
  const historyId = `work-run-history-${work.id}`;
  const historyToggle = useRef<HTMLButtonElement>(null);
  const browserTaskId = conversationWork && !conversationWork.scheduledOrigin && !conversationWork.fromWechat ? conversationWork.id : undefined;
  const browser = useBrowserWorkspace(browserTaskId);
  const browserOpen = browser.available && browser.open;
  const browserToggle = useRef<HTMLButtonElement | null>(null);
  const inspector = useRef<HTMLDialogElement | null>(null);
  const addToConversation = useRef<AddFileToConversation>(null);
  const addFromResults: AddFileToConversation = useCallback(async file => {
    if (!addToConversation.current) throw new Error('对话输入框未就绪，请重试。');
    await addToConversation.current(file);
    setPanel(null);
  }, []);
  const [mediaSummary, setMediaSummary] = useState<MediaArtifactsSummary>({ images: null, videos: null, error: null, retryState: 'checking' });
  const handleMediaSummary = useCallback((summary: typeof mediaSummary) => setMediaSummary(summary), []);
  const noConversationResults = mediaSummary.images === 0 && mediaSummary.videos === 0 && !mediaSummary.error && mediaSummary.retryState === 'clear';
  const cloudDocuments = (work.cloudDocuments ?? []).flatMap(document => {
    const parsed = cloudDocumentResultSchema.safeParse(document);
    return parsed.success ? [parsed.data] : [];
  });
  const showEmptyResults = work.deliverables.length === 0 && cloudDocuments.length === 0 && (isConversation ? noConversationResults : !work.arrangementExecution?.media?.length);
  const savedImages = !isConversation && scheduledExecutionClosed ? savedArrangementImages(work.arrangementExecution?.media ?? [], work.deliverables) : [];
  const resultCount = work.deliverables.length + cloudDocuments.length + (isConversation ? (mediaSummary.images ?? 0) + (mediaSummary.videos ?? 0) : savedImages.length);
  const inspectorCloseButton = useRef<HTMLButtonElement | null>(null);
  useEffect(() => {
    const dialog = inspector.current;
    if (!dialog) return;
    if (panel) {
      if (!dialog.open) dialog.showModal();
      inspectorCloseButton.current?.focus();
    } else if (dialog.open) dialog.close();
  }, [panel]);
  useEffect(() => {
    const dialog = inspector.current;
    return () => { if (dialog?.open) dialog.close(); };
  }, []);
  const openInspector = (next: Exclude<Panel, null>) => setPanel(current => current === next ? null : next);
  const facts = {
    start: (
      <span className="ent-wk-infobar-item">
        <small>{runStartedAt === null ? '创建' : '开始'}</small>
        <strong>{dayTimeText(runStartedAt ?? work.createdAt)}</strong>
      </span>
    ),
    elapsed: (
      <span className="ent-wk-infobar-item">
        <small>{work.executionHealth === 'start-failed' ? '启动失败' : runStartedAt === null ? '排队等待' : over ? '本轮耗时' : '本轮已运行'}</small>
        <strong>{runStartedAt === null
          ? work.executionHealth === 'start-failed' ? '未启动' : work.isActive && work.queuedAt ? durationText(Date.now() - work.queuedAt) : work.status === 'arranging' ? '尚未开始' : '未知'
          : over ? runEndedAt === null ? '未知' : durationText(runEndedAt - runStartedAt)
            : durationText(Date.now() - runStartedAt)}</strong>
      </span>
    ),
    directory: (
      <span className="ent-wk-infobar-item workdir">
        <small>工作目录</small>
        <strong>{work.workDir ? <PathValue path={work.workDir} /> : '默认工作场地'}</strong>
      </span>
    ),
    progress: (
      <span className="ent-wk-infobar-progress">
        <span className={`ent-bar${finished ? ' complete' : ''}${mediaPhaseLabel ? ' media-waiting' : ''}`}>
          <span><i className={over ? 'full' : undefined} style={{ width: mediaPhaseLabel ? '38%' : `${Math.min(100, Math.max(2, percent))}%` }} /></span>
          <b>{scheduledStatus ?? mediaPhaseLabel ?? `${percent}%`}</b>
        </span>
      </span>
    ),
  };
  const transcript = !isConversation && <ArrangementTranscript work={displayWork} employees={workspace.employees} scopeKey={workspace.attachmentScopeKey}
    scheduledStatus={scheduledStatus} onScheduledHistory={scheduledIssue || canDiscussResult ? undefined : openScheduledHistory}
    scheduledActions={canDiscussResult && origin && <ScheduledFollowupSource source={{ ...origin, taskId: work.id }}
      workspace={workspace} schedule={schedule} showIdentity={false} />}
    embedded={(!origin && !work.isActive) || canDiscussResult} busy={workspace.busy} onStop={workspace.stopWork} onResults={() => openInspector('results')} />;
  const runRecord = <div className="ent-scheduled-run-record">{transcript}</div>;
  const showRunHistory = Boolean(origin && !isConversation);
  const runHistory = historyOpen && showRunHistory && origin ? scheduledTaskRuns(schedule.data, origin.definitionId) : [];
  const worksByRun = new Map(runHistory.length ? workspace.works.flatMap(item => item.scheduledOrigin?.definitionId === origin?.definitionId
    && item.scheduledOrigin ? [[item.scheduledOrigin.occurrenceId, item.id] as const] : []) : []);
  const hasRunWork = (run: ScheduledOccurrence) => worksByRun.get(run.id) === run.taskId;
  const selectRun = (run: ScheduledOccurrence) => {
    if (run.id === scheduledRun?.id) return;
    if (hasRunWork(run)) workspace.navigate({ name: 'work', workId: run.taskId });
    else if (definition) workspace.navigate(scheduledHistoryRoute({ definitionId: run.definitionId, occurrenceId: run.id }));
  };
  const closeRunHistory = () => {
    setHistoryOpen(false);
    historyToggle.current?.focus();
  };
  const nextScheduledRun = definition?.enabled && !definition.deleted ? definition.nextRunAt : null;

  return (
    <div className="ent-page ent-wk">
      <div className="ent-wk-head">
        <WorkStatusIcon work={headingStatus === work.status ? work : { ...work, status: headingStatus }} />
        <WorkTypeTag workType={work.workType} />
        <h1>{work.title}</h1>
        <div className="ent-wk-head-actions">
          {isConversation && !origin && !work.fromWechat ? <WechatConversationAttachments taskId={work.id} /> : null}
          {browser.available && <IconHint label={browserOpen ? '收起浏览器' : '打开浏览器工作区'} side="bottom">
            <button ref={browserToggle} type="button" className="ent-icon-btn ent-wk-inspector-trigger" aria-label="浏览器工作区"
              aria-expanded={browserOpen} disabled={browser.waiting} onClick={browser.toggle}><PanelRight size={16} aria-hidden /></button>
          </IconHint>}
          <IconHint label="产出结果" side="bottom"><button type="button" className="ent-icon-btn ent-wk-inspector-trigger" aria-label="查看产出结果" aria-haspopup="dialog" aria-controls={`work-inspector-${work.id}`} aria-expanded={panel === 'results'} onClick={() => openInspector('results')}><FileOutput size={16} aria-hidden /></button></IconHint>
          {isConversation ? <IconHint label="工作过程" side="bottom"><button type="button" className="ent-icon-btn ent-wk-inspector-trigger" aria-label="查看工作过程" aria-haspopup="dialog" aria-controls={`work-inspector-${work.id}`} aria-expanded={panel === 'process'} onClick={() => openInspector('process')}><LoaderCircle size={16} aria-hidden /></button></IconHint> : null}
          <IconHint label="工作信息" side="bottom"><button type="button" className="ent-icon-btn ent-wk-inspector-trigger" aria-label="查看工作信息" aria-haspopup="dialog" aria-controls={`work-inspector-${work.id}`} aria-expanded={panel === 'info'} onClick={() => openInspector('info')}><Info size={16} aria-hidden /></button></IconHint>
          <IconHint label="使用技能" side="bottom"><button type="button" className="ent-icon-btn ent-wk-inspector-trigger" aria-label="查看使用技能" aria-haspopup="dialog" aria-controls={`work-inspector-${work.id}`} aria-expanded={panel === 'skills'} onClick={() => openInspector('skills')}><Sparkles size={16} aria-hidden /></button></IconHint>
          {showRunHistory && <IconHint label={historyOpen ? '收起定时任务详情' : '查看定时任务详情'} side="bottom">
            <button ref={historyToggle} type="button" className="ent-icon-btn ent-wk-inspector-trigger" aria-label="定时任务详情"
              aria-controls={historyId} aria-expanded={historyOpen} onClick={() => setHistoryOpen(open => !open)}><History size={16} aria-hidden /></button>
          </IconHint>}
        </div>
      </div>

      {/* 编排名单独立滚动；对话任务继续使用紧凑的单人信息。 */}
      <div className={`ent-wk-infobar${isConversation ? '' : ' ent-wk-infobar-flow'}`}>
        {isConversation || !team.length ? (
          <span className="ent-wk-infobar-who">
            {work.fromWechat ? <MessageCircle className="wechat-logo" size={18} aria-hidden /> : <EmployeeFace employee={team[0]} name={work.currentEmployeeName} size="sm" round />}
            <span>
              <strong>{team[0]?.name ?? work.currentEmployeeName}</strong>
              <small>{work.fromWechat ? '微信连接器' : team[0]?.roleName ?? '硅基员工'}</small>
            </span>
          </span>
        ) : (
          <section className="ent-wk-team" aria-label="协作员工">
            <strong>{team.length} 位同事协作</strong>
            <ul className="ent-wk-team-list" aria-label="参与员工" tabIndex={0}>
              {team.map(member => (
                <li key={member.id}>
                  <EmployeeFace employee={member} name={member.name} size="sm" round />
                  <span className="ent-wk-team-name">{member.name}</span>
                </li>
              ))}
            </ul>
          </section>
        )}
        <span className="ent-wk-infobar-sep" aria-hidden />
        {isConversation ? <>{facts.start}{facts.elapsed}{facts.directory}{facts.progress}</> : (
          <div className="ent-wk-infobar-meta">
            <div className="ent-wk-infobar-summary">{facts.start}{facts.elapsed}{facts.progress}</div>
            {facts.directory}
          </div>
        )}
      </div>

      <div className={`ent-wk-detail${showRunHistory && historyOpen ? ' ent-wk-detail-with-run-history' : ''}`}>
        {/* 主轴：两种工作类型都以内容为主体，内部滚动 */}
        <div className="ent-wk-detail-main" hidden={browserOpen && browser.expanded}>
          {!origin && !work.fromWechat && <NeedsYou work={work} workspace={workspace} mediaRetryState={isConversation ? mediaSummary.retryState : 'clear'} conversationSkipped={conversationSkipped} conversationSwitching={isConversation && conversationSwitching} onViewResults={() => openInspector('results')} />}
          {!origin && !isConversation && <InlineFileApproval taskId={work.id} />}
          {!origin && work.kind === 'flow' ? <FailedNodeActions work={work} busy={workspace.busy} onRetry={workspace.retryWork} /> : null}
          {scheduledIssue && <section className={`ent-flow-act${scheduledWarning ? '' : ' danger'} ent-failure-notice`} aria-label={scheduledWarning ? '定时执行警告' : '定时执行异常'}>
            <div className="ent-failure-row">
              <p className="ent-failure-reason" role="status" title={scheduledIssue}>{scheduledIssue}</p>
              {openScheduledHistory && !work.isActive && <IconHint label="查看执行记录" side="top">
                <button type="button" className="ent-icon-btn ent-failure-retry" aria-label="查看执行记录" onClick={openScheduledHistory}>
                  <History size={15} aria-hidden />
                </button>
              </IconHint>}
            </div>
          </section>}

          {isConversation && work.scheduledFollowup && <div className="ent-scheduled-followup">
            <ScheduledFollowupSource source={work.scheduledFollowup} workspace={workspace} schedule={schedule}
              fallbackTitle={workspace.works.find(item => item.id === work.scheduledFollowup?.taskId)?.title} />
          </div>}
          {isConversation ? <section className="ent-chat-panel" aria-label="工作对话">
            <WorkConversation key={`${workspace.attachmentScopeKey}:${work.id}`} openScriptPanel={setPanel} rerunDisabled={rerunDisabled} followupPermission={followupPermission} work={work} workspace={workspace} mediaRetryState={mediaSummary.retryState} onSkippedChange={setConversationSkipped} onSwitchingChange={setConversationSwitching} addFileRef={addToConversation} />
          </section> : !origin ? (work.isActive ? transcript : <ArrangementDiscussion work={work} workspace={workspace} execution={transcript} />)
            : canDiscussResult ? <section className="ent-chat-panel ent-execution-chat ent-scheduled-chat" aria-label="本次定时执行的对话">
            {followup ? <WorkConversation key={followup.id} rerunDisabled={rerunDisabled} followupPermission={followupPermission} work={followup} workspace={workspace} addFileRef={addToConversation}
              mediaRetryState={mediaSummary.retryState} onSkippedChange={setConversationSkipped} onSwitchingChange={setConversationSwitching} beforeMessages={runRecord}
              beforeComposer={<>
                <NeedsYou work={followup} workspace={workspace} mediaRetryState={mediaSummary.retryState}
                  conversationSkipped={conversationSkipped} conversationSwitching={conversationSwitching} onViewResults={() => openInspector('results')} />
                <InlineFileApproval taskId={followup.id} />
              </>} /> : <>
              <div className="ent-conversation-body">{runRecord}</div>
              <div className="ent-conversation-foot">
                {linkedConversation ? <p className="ent-hint" role="status">
                  {linkedConversation.workType.state === 'loading' ? '正在读取本次对话…' : '暂时无法读取本次对话。'}
                  {linkedConversation.workType.state === 'unavailable' && <button type="button" className="ent-btn sm" onClick={workspace.retryWorkTypes}>重新读取</button>}
                </p> : <ScheduledFollowupComposer rerunDisabled={rerunDisabled} followupPermission={followupPermission} work={work} workspace={workspace} resultFiles={followupFiles} />}
              </div>
            </>}
          </section> : transcript}
          {isConversation && !origin && <InlineFileApproval taskId={work.id} />}
        </div>
        {showRunHistory && <aside id={historyId} className="ent-wk-run-history" aria-label="定时任务详情" hidden={!historyOpen}
          onKeyDown={event => { if (event.key === 'Escape') { event.stopPropagation(); closeRunHistory(); } }}>
          <header className="ent-wk-run-history-heading">
            <div className="ent-sch-tabs" role="tablist" aria-label="定时任务详情">
              {scheduledDetailTabs.map(({ id, label }, index) => <button key={id} type="button" role="tab" id={`${historyId}-tab-${id}`}
                aria-selected={scheduledTab === id} aria-controls={`${historyId}-panel-${id}`} tabIndex={scheduledTab === id ? 0 : -1}
                onClick={() => setScheduledTab(id)} onKeyDown={event => {
                  if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
                  event.preventDefault();
                  const target = scheduledDetailTabs[event.key === 'Home' ? 0 : event.key === 'End' ? 1 : 1 - index].id;
                  setScheduledTab(target);
                  event.currentTarget.ownerDocument.getElementById(`${historyId}-tab-${target}`)?.focus();
                }}>{label}</button>)}
            </div>
            <button type="button" className="ent-icon-btn ent-wk-inspector-trigger" aria-label="收起定时任务详情" onClick={closeRunHistory}><X size={16} aria-hidden /></button>
          </header>
          {schedule.error && <div className="ent-wk-run-history-notice" role="alert">
            <p>{schedule.error}</p>
            <button type="button" className="ent-btn sm" onClick={() => void schedule.refresh()}>重新加载</button>
          </div>}
          <div className="ent-wk-run-history-panel" role="tabpanel" id={`${historyId}-panel-runs`} aria-labelledby={`${historyId}-tab-runs`}
            tabIndex={0} hidden={scheduledTab !== 'runs'}>
            {runHistory.length > 0 ? <ScheduledRunTimepoints runs={runHistory} selectedId={scheduledRun?.id}
              onSelect={selectRun} unavailable={run => !definition && !hasRunWork(run)} />
              : !schedule.error && <p className="ent-wk-run-history-notice" role="status">{schedule.loading ? '正在读取运行记录…' : '还没有运行记录'}</p>}
            {definition && nextScheduledRun != null && <p className="ent-wk-run-history-next">下次运行 <time dateTime={new Date(nextScheduledRun).toISOString()}
              title={definition.input.timezone}>{scheduleTime(nextScheduledRun, definition.input.timezone)}</time></p>}
          </div>
          <div className="ent-wk-run-history-panel ent-wk-schedule-configuration" role="tabpanel" id={`${historyId}-panel-configuration`}
            aria-labelledby={`${historyId}-tab-configuration`} tabIndex={0} hidden={scheduledTab !== 'configuration'}>
            {historyOpen && scheduledTab === 'configuration' && (definition ? <ScheduledTaskConfiguration definition={definition} />
              : !schedule.error && <p className="ent-wk-run-history-notice" role="status">{schedule.loading ? '正在读取任务配置…' : '任务配置不可用'}</p>)}
          </div>
        </aside>}
        {browserTaskId && browserOpen && <BrowserWorkspacePanel taskId={browserTaskId} browser={browser}
          obscured={panel !== null} onClosed={() => browserToggle.current?.focus()} />}

        {/* 原生模态面板悬浮在工作空间上方，查询组件在关闭时仍保持挂载。 */}
        <dialog
          ref={inspector}
          id={`work-inspector-${work.id}`}
          className={`ent-wk-inspector${panel === 'results' ? ' ent-wk-inspector-results' : ''}`}
          aria-modal="true"
          aria-label="工作详情面板"
          aria-labelledby={`work-inspector-title-${work.id}`}
          onCancel={event => {
            if (event.target !== event.currentTarget) return;
            event.preventDefault();
            setPanel(null);
          }}
          onClose={event => { if (event.target === event.currentTarget) setPanel(null); }}
          onClick={event => {
            if (event.target !== event.currentTarget) return;
            const rect = event.currentTarget.getBoundingClientRect();
            if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) setPanel(null);
          }}
        >
          <div className="ent-wk-inspector-heading">
            <strong id={`work-inspector-title-${work.id}`}>{panel === 'results' ? '产出结果' : panel === 'process' ? '工作过程' : panel === 'skills' ? '使用技能' : '工作信息'}</strong>
            {panel === 'results' && resultCount > 0 ? <span className="ent-wk-result-count">{resultCount} 个文件</span> : null}
            <button ref={inspectorCloseButton} type="button" className="ent-icon-btn" aria-label="关闭详情面板" onClick={() => setPanel(null)}><X size={16} aria-hidden /></button>
          </div>
          <section className="ent-panel ent-wk-inspector-content" aria-label="使用技能" hidden={panel !== 'skills'}>
            <WorkSkills work={work} scopeKey={workspace.attachmentScopeKey} visible={panel === 'skills'} />
          </section>
          <section className="ent-panel ent-wk-inspector-content ent-wk-results-content" aria-label="产出结果" hidden={panel !== 'results'}>
            <FileAttachmentTarget.Provider value={conversationWork && !conversationWork.fromWechat ? addFromResults : null}>
            {conversationWork ? <MediaArtifactsPanel taskId={conversationWork.id} retryRunId={conversationWork.lastRunId} visible={panel === 'results'} onSummary={handleMediaSummary} presentation="results" /> : null}
            {!isConversation && panel === 'results' && work.arrangementExecution?.media?.length ? <ArrangementMediaPanel media={work.arrangementExecution.media} deliverables={work.deliverables} closed={scheduledExecutionClosed} /> : null}
            {work.deliverables.length || savedImages.length || cloudDocuments.length ? (
              <div className="ent-wk-final-files">
                {groupDeliverables(work.deliverables, isConversation).map(group => (
                  <section key={group.key} className="ent-wk-final-group">
                    {group.title ? <h3>{group.title}</h3> : null}
                    <div className="result-file-list">
                      {group.files.map(file => <ResultFileCard key={file.id} taskId={work.id} file={file} visible={panel === 'results'} presentation="list" />)}
                    </div>
                  </section>
                ))}
                {cloudDocuments.length ? <section className="ent-wk-final-group" aria-label="云文档">
                  <div className="result-file-list">
                    {cloudDocuments.map(document => <div className="result-file-card-list" key={`${document.provider}:${document.fileId}`}>
                      <div className="result-file-footer">
                        <span className="result-list-file-icon"><Cloud size={17} aria-hidden /></span>
                        <div className="result-list-file-label"><strong className="result-file-name" title={document.name}>{document.name}</strong><small>金山文档 · 在线</small></div>
                        <div className="result-file-actions">
                          <a className="ent-btn" href={document.url} target="_blank" rel="noopener noreferrer" aria-label={`打开在线文档：${document.name}`}>
                            <ExternalLink size={14} aria-hidden />打开在线文档
                          </a>
                        </div>
                      </div>
                    </div>)}
                  </div>
                </section> : null}
                {panel === 'results' && savedImages.length > 0 ? <section className="ent-wk-final-group">
                  <h3>已保存 · 未验收</h3>
                  <div className="result-file-list">
                    {savedImages.map(file => <ResultFileCard key={file.id} taskId={work.id} file={file} presentation="list" mediaRequest={{ taskId: work.id, assetId: file.id }} />)}
                  </div>
                </section> : null}
              </div>
            ) : showEmptyResults ? <div className="ent-wk-results-empty" role="status">
              <span><Inbox size={18} aria-hidden /></span>
              <strong>暂无产出结果</strong>
              <p>该工作目前没有可查看的文件。</p>
            </div> : null}
            </FileAttachmentTarget.Provider>
          </section>

          {/* 普通会话的结构化活动仍可单独查看。 */}
          {isConversation ? <section className="ent-panel ent-wk-inspector-content" aria-label="工作过程" hidden={panel !== 'process'}>
            <WorkScriptJobs key={work.id} jobs={work.scriptJobs ?? []} viewResults={() => setPanel('results')} />
            <Process work={work} workspace={workspace} />
          </section> : null}

          {/* 工作信息按需打开，不占用消息区。 */}
          <section className="ent-panel ent-wk-inspector-content" aria-label="工作信息" hidden={panel !== 'info'}>
            <div className="ent-wk-info-facts"><span>{team.length ? `${team.length} 位协作员工` : work.currentEmployeeName}</span><span>创建于 {dayTimeText(work.createdAt)}</span><span>{runStartedAt === null ? '尚未开始' : `开始于 ${dayTimeText(runStartedAt)}`}</span><span>{over && runEndedAt !== null ? `结束于 ${dayTimeText(runEndedAt)}` : scheduledExecutionClosed ? '执行已结束' : '仍在执行'}</span><span>{work.workDir || '默认工作目录'}</span></div>
            <MoreInfo work={displayWork} stopReason={isConversation && (work.status === 'failed' || work.status === 'paused') ? mediaRetryNotice(mediaSummary.retryState) ?? work.stopReason : work.stopReason} />
            <button type="button" className="ent-btn danger ghost sm" disabled={workspace.busy || linkedConversation?.isActive} onClick={() => { void workspace.deleteWork(work.id); }}><Trash2 size={13} aria-hidden />删除记录</button>

          </section>
        </dialog>
      </div>
    </div>
  );
}

/** 等待确认、失败与终止后的恢复操作始终留在主对话区。 */
function NeedsYou({ work, workspace, mediaRetryState, conversationSkipped, conversationSwitching = false, onViewResults }: {
  work: WorkItem; workspace: EnterpriseWorkspace; mediaRetryState: MediaRetryState; conversationSkipped: boolean; conversationSwitching?: boolean; onViewResults: () => void;
}) {

  const execution = work.arrangementExecution;
  const missing = execution?.nodes.filter(node => node.status === 'waiting-employee') ?? [];
  const canReply = (work.status === 'running' || work.status === 'waiting-user') &&
    (execution?.status === 'running' || execution?.status === 'waiting-user');
  const waiting = canReply ? execution.nodes.filter(node => node.status === 'interrupted' && node.inputRequest) : [];
  if (waiting.length || missing.length) return <section className="ent-flow-act ent-media-input-requests" aria-label={missing.length ? '等待替代员工' : '补充媒体规格'}>
    {missing.map(node => <ReplacementEmployeeActions key={node.nodeId} work={work} workspace={workspace} node={node} />)}
    {waiting.map(node => <MediaInputReplyForm key={node.inputRequest!.requestId} work={work} workspace={workspace} nodeId={node.nodeId} request={node.inputRequest!} />)}
  </section>;

  if (work.status === 'waiting-user' && execution?.status === 'waiting-user' && execution.nodes.some(node => node.pendingConfirmation)) {
    return (
      <div className="ent-flow-act">
        <AlertTriangle size={16} aria-hidden />
        <p>现在需要你：{work.nextUserAction ?? '看一下结果再决定怎么继续'}</p>
        <button type="button" className="ent-btn primary sm" onClick={() => void workspace.confirmStep(work.id)} disabled={workspace.busy}>
          <CheckCircle2 size={13} aria-hidden />
          确认，继续
        </button>
      </div>
    );
  }

  if (conversationSwitching) return null;

  if ((work.status === 'failed' || work.status === 'paused') && mediaRetryState !== 'clear') {
    const checking = mediaRetryState === 'checking';
    return <div className="ent-flow-act danger" aria-label={work.status === 'failed' ? '任务失败' : '任务已终止'}>
      <AlertTriangle size={16} aria-hidden />
      <p role="status">{mediaRetryNotice(mediaRetryState)}</p>
      {!checking && <button type="button" className="ent-btn sm" onClick={onViewResults}>查看原任务</button>}
    </div>;
  }

  if (conversationSkipped) return null;

  if (work.status === 'failed') {
    if (work.kind === 'flow' && execution?.nodes.some(node => node.status === 'failed')) return null;
    return (
      <div className="ent-flow-act danger ent-failure-notice" aria-label="任务失败">
        <FailureRetryRow reason={work.stopReason?.trim() || work.nextUserAction?.trim() || '任务执行失败'}
          busy={workspace.busy} onRetry={() => void workspace.retryWork(work.id)} />
      </div>
    );
  }

  if (work.status === 'paused') {
    return (
      <div className="ent-flow-act quiet">
        <StopCircle size={16} aria-hidden />
        <p>这项工作已终止{work.stopReason ? `：${work.stopReason}` : ''}。已完成的动作和已产出的文件都还留着。</p>
        <button type="button" className="ent-btn primary sm" onClick={() => void workspace.retryWork(work.id)} disabled={workspace.busy}>
          <RotateCcw size={13} aria-hidden />
          重新执行
        </button>
      </div>
    );
  }

  return null;
}

function ReplacementEmployeeActions({ work, workspace, node }: {
  work: WorkItem; workspace: EnterpriseWorkspace; node: import('../../shared/types').ArrangementNodeExecutionSnapshot;
}) {
  const [pending, setPending] = useState(false);
  const replacement = node.employeeReplacement;
  const disabled = pending || workspace.busy || work.isActive;
  const title = work.steps.find(step => step.id === node.nodeId)?.title ?? node.nodeId;
  return <div className="ent-media-input-form">
    <strong>{title}等待替代员工</strong>
    <p>{replacement?.reason ?? '原执行员工已不可用，已完成成果保留。'}</p>
    {(replacement?.candidates ?? []).map(candidate => {
      const request = replacement?.accessRequests?.find(item => item.employeeId === candidate.employeeId && item.source === candidate.source);
      return <div key={`${candidate.source}:${candidate.employeeId}`}>
        <p>{candidate.name} · {candidate.source === 'enterprise' ? '公司员工' : '平台员工'}</p>
        <p>{candidate.rationale}</p>
        {request ? <p role="status">{({ PENDING: '已申请，等待审批', APPROVED: '已获批，等待执行权限生效后自动继续', REJECTED: '申请未通过', CANCELLED: '申请已取消' })[request.status]}{request.message ? `：${request.message}` : ''}</p>
          : <button type="button" className="ent-btn primary sm" disabled={disabled} onClick={() => {
            setPending(true);
            void workspace.requestReplacementAccess(work.id, node.nodeId, candidate.employeeId).finally(() => setPending(false));
          }}><CheckCircle2 size={13} aria-hidden />申请员工</button>}
      </div>;
    })}
    {!replacement?.candidates?.length ? <p>暂未找到合适人选，可在员工目录更新后重新查找。</p> : null}
    {work.isActive ? <small>其他节点仍在执行，结束后可申请；也可现在重新查找。</small> : null}
    <button type="button" className="ent-btn sm" disabled={pending || workspace.busy} onClick={() => void workspace.retryWork(work.id, node.nodeId)}>
      <RotateCcw size={13} aria-hidden />重新查找
    </button>
  </div>;
}

function MediaInputReplyForm({ work, workspace, nodeId, request }: {
  work: WorkItem; workspace: EnterpriseWorkspace; nodeId: string; request: import('../../shared/arrangement-input').ArrangementInputRequest;
}) {
  const [text, setText] = useState('');
  const input = useRef<HTMLTextAreaElement>(null);
  const files = useTextReferenceComposer({ input, value: text, update: setText, bindingKey: `${workspace.attachmentScopeKey}:${work.id}:${nodeId}:${request.requestId}`, disabled: workspace.busy });
  const { mention } = files;
  const title = work.steps.find(step => step.id === nodeId)?.title ?? '当前媒体工作';
  return <form className="ent-media-input-form" onSubmit={event => {
    event.preventDefault();
    if (!workspace.busy && !files.blocked && text.trim()) void workspace.retryWork(work.id, nodeId, { requestId: request.requestId, text: mention.submissionText.trim(), ...(files.referenceFiles ? { referenceFiles: files.referenceFiles } : {}) });
  }}>
    <strong>{title}需要补充信息</strong>
    <p>{request.question}</p>
    <small>补充尚未确定的规格。已确认要求和已提交的生成任务会保留；修改它们需要重新编排。</small>
    <label>
      <span>补充规格或用途</span>
      <FileMentionEditor mention={mention} ref={input} {...mention.editorAria} value={text} onChange={event => mention.change(event.currentTarget, (event.nativeEvent as InputEvent).inputType)} onCompositionStart={mention.compositionStart} onCompositionEnd={event => mention.compositionEnd(event.currentTarget)} onKeyDown={mention.keyDown} maxLength={4_000} rows={3}
        placeholder="例如：用于手机竖屏展示，8 秒，无音频；其他规格请根据用途提出方案。" disabled={workspace.busy} required />
    </label>
    <FileMentionChips mention={mention} />
    <div className="ent-file-reference-tools"><FileMentionPicker mention={mention} />{files.error && <span role="alert" className="ent-file-mention-error">{files.error}</span>}</div>
    <button type="submit" className="ent-btn primary sm" disabled={workspace.busy || files.blocked || !text.trim()}>提交补充并继续</button>
  </form>;
}

/**
 * 「更多信息」。默认折叠，展开时高度从 0fr 过渡到 1fr（220ms），箭头同时转 180°。
 * 用受控的按钮 + 网格行高而不是 <details>：<details> 的高度没法过渡，
 * 点开就是一次硬跳。
 */
function MoreInfo({ work, stopReason }: { work: WorkItem; stopReason: WorkItem['stopReason'] }) {
  const [open, setOpen] = useState(false);
  return (
    <section className={`ent-wk-more${open ? ' open' : ''}`}>
      <button type="button" onClick={() => setOpen(value => !value)} aria-expanded={open}>
        更多信息
        <ChevronDown size={14} aria-hidden />
      </button>
      <div className="ent-wk-more-fold" aria-hidden={!open}>
        <div>
          <h3>工作目标</h3>
          <p className="ent-prose">{work.goal || '没有单独写目标。'}</p>
          {work.sharedContext.confirmedInputs.length ? (
            <>
              <h3>你已确认可以使用的资料</h3>
              <ul className="ent-list good">
                {work.sharedContext.confirmedInputs.map(item => <li key={item}>{item}</li>)}
              </ul>
            </>
          ) : null}
          {work.steps.length ? (
            <>
              <h3>工作步骤</h3>
              <ol className="ent-work-steps">
                {work.steps.map((step, index) => (
                  <li key={step.id} className={step.state}>
                    <span className="ent-work-step-no">{index + 1}</span>
                    <span>
                      <strong>{step.title}</strong>
                      <small>{step.employeeName}{step.output ? ` · 产出 ${step.output}` : ''}</small>
                    </span>
                    <StepStateChip value={step.state} />
                  </li>
                ))}
              </ol>
            </>
          ) : null}
          {stopReason ? (
            <>
              <h3>{work.status === 'paused' ? '终止原因' : '中断原因'}</h3>
              <p className="ent-prose">{stopReason}</p>
            </>
          ) : null}
        </div>
      </div>
    </section>
  );
}

/** 参与这项工作的员工，去重后按「当前负责人在最前」排。 */
function useTeam(work: WorkItem, workspace: EnterpriseWorkspace): SiliconEmployee[] {
  return useMemo(() => {
    const ids = [...new Set([work.currentEmployeeId, ...work.participants, ...work.steps.map(step => step.employeeId)])].filter(Boolean);
    return ids
      .map(id => id === GENERAL_ASSISTANT_ID ? generalAssistant([]) : workspace.employees.find(item => item.id === id))
      .filter((item): item is SiliconEmployee => Boolean(item));
  }, [work, workspace.employees]);
}

/**
 * 进度圆环。百分比写在环心 —— 环只回答「大概到哪了」，精确值靠数字。
 * 进行中的工作打开页面时从 0 平滑走到实际进度（900ms ease-out），只走一次，不循环。
 * 走的是 stroke-dashoffset 而不是 dasharray：后者过渡时两段虚线会一起变，边缘会抖。
 */
/** 工作过程。多人协作时上面一排页签按人筛，单人工作不出现页签。 */
/** 用户只看结构化动作；原始日志仍由后台保留，不在详情页呈现。 */
function Process({ work }: { work: WorkItem; workspace: EnterpriseWorkspace }) {
  return (
    <section className="ent-work-process">
      <p className="ent-process-current" role="status">当前：{currentWorkOperation(work.status, work.activities, work.isActive, work.queuedAt)}</p>
      {work.activities.length ? (
        <ol className="ent-wk-activity-list" aria-label="工作执行记录" tabIndex={0}>
          {work.activities.map(activity => <WorkActivityRow key={`${activity.runId}:${activity.id}`} activity={activity} />)}
        </ol>
      ) : work.timeline.length ? (
        /*
          结构化动作只活在运行中的会话里，结束（或重启应用）之后就没了；
          但「做完了也该看得到过程」—— 这时回落到持久化的时间线：
          它由后台日志与产出记录建成，和工作记录页展开的那份是同一个数据。
        */
        <ol className="ent-timeline" aria-label="工作执行记录">
          {work.timeline.map(entry => (
            <li key={entry.id} className={entry.kind}>
              <span className="ent-timeline-dot" aria-hidden />
              <span className="ent-timeline-body">
                <strong>{entry.actor}</strong>
                <span>{entry.text}</span>
                <small>{clockTime(entry.at)}</small>
              </span>
            </li>
          ))}
        </ol>
      ) : <p className="ent-hint">暂无可展示的执行步骤。</p>}
    </section>
  );
}

function FailedNodeActions({ work, busy, onRetry }: { work: WorkItem; busy: boolean; onRetry: (workId: string, nodeId: string) => Promise<void> }) {
  const execution = work.arrangementExecution;
  const failed = execution?.nodes.filter(node => node.status === 'failed') ?? [];
  if (!failed.length) return null;
  const titles = new Map(work.steps.map(step => [step.id, step.title]));
  return (
    <section className="ent-flow-act danger ent-failure-notice ent-failed-node-actions" aria-label="失败节点操作">
      {failed.map(node => {
        const title = titles.get(node.nodeId) ?? node.nodeId;
        const issues = new Set<string>();
        for (const item of execution?.media ?? []) {
          const issue = item.issue?.trim();
          if (item.nodeId === node.nodeId && item.phase === 'blocked' && issue) issues.add(issue);
        }
        const reason = issues.size ? [...issues].join('；')
          : work.status === 'failed' ? work.stopReason?.trim() || work.nextUserAction?.trim() : null;
        return <FailureRetryRow key={node.nodeId} reason={`${title}：${reason || '节点执行失败'}`}
          hint={`重试任务：${title}`} label={`重试此节点：${title}`} busy={busy} onRetry={() => void onRetry(work.id, node.nodeId)} />;
      })}
    </section>
  );
}

function FailureRetryRow({ reason, hint = '重试任务', label = '重试任务', busy, onRetry }: {
  reason: string; hint?: string; label?: string; busy: boolean; onRetry: () => void;
}) {
  return <div className="ent-failure-row">
    <p className="ent-failure-reason" title={reason}>{reason}</p>
    <IconHint label={hint} side="top">
      <span className="ent-failure-retry-hint">
        <button type="button" className="ent-icon-btn ent-failure-retry" aria-label={label} disabled={busy} onClick={onRetry}>
          <RotateCcw size={15} aria-hidden />
        </button>
      </span>
    </IconHint>
  </div>;
}

function WorkActivityRow({ activity }: { activity: WorkActivity }) {
  const waitingRetry = activity.state === 'waiting-retry';
  const stateLabel = waitingRetry ? '等待重试' : activity.state === 'running'
    ? '进行中'
    : activity.state === 'waiting-user'
      ? '等待确认'
      : activity.state === 'failed'
        ? '失败'
        : '已完成';
  return (
    <li className={`ent-wk-activity ${activity.state}`}>
      <span className="ent-wk-activity-icon" aria-hidden>
        {activity.state === 'running' || waitingRetry ? <LoaderCircle size={14} className={waitingRetry ? undefined : 'ent-spin'} /> : activity.state === 'failed' ? <XCircle size={14} /> : activity.state === 'waiting-user' ? <AlertTriangle size={14} /> : <CheckCircle2 size={14} />}
      </span>
      <span className="ent-wk-activity-copy"><strong>{processActivityLabel(activity)}</strong><small>{stateLabel}</small></span>
      <time>{hhmm(activity.endedAt ?? activity.startedAt)}</time>
    </li>
  );
}

function groupDeliverables(files: WorkItem['deliverables'], isConversation: boolean): Array<{ key: string; title: string; files: WorkItem['deliverables'] }> {
  const groups: Array<{ key: string; title: string; files: WorkItem['deliverables'] }> = [];
  if (!isConversation) {
    for (const category of ['final', 'intermediate', 'unverified'] as const) {
      const categorizedFiles = files.filter(file => file.category === category);
      if (categorizedFiles.length) groups.push({
        key: category,
        title: category === 'final' ? '最终产物' : category === 'intermediate' ? '中间产物' : '已产出 · 未验收',
        files: categorizedFiles,
      });
    }
  }
  for (const file of files) {
    if (!isConversation && file.category) continue;
    const key = file.nodeId ?? 'all';
    let group = groups.find(item => item.key === key);
    if (!group) {
      group = { key, title: file.nodeTitle ?? '', files: [] };
      groups.push(group);
    }
    group.files.push(file);
  }
  return groups;
}
/** 只缩短目录的展示文本；悬停和复制始终使用完整路径。 */
function PathValue({ path }: { path: string }) {
  const { capture } = useOperationFeedback(path);
  const copyPath = async () => {
    const notice = capture();
    if (!await copy(path)) notice.show('路径复制失败，请重试；仍失败时可手动复制路径。');
  };
  const separator = path.includes('\\') ? '\\' : '/';
  const parts = path.split(/[\\/]/).filter(Boolean);
  const label = parts.length > 2 ? `…${separator}${parts.slice(-2).join(separator)}` : path;
  return (
    <span className="ent-wk-path">
      <span title={path}>{label}</span>
      <button type="button" className="ent-wk-copy" onClick={() => void copyPath()} aria-label="复制工作目录" title="复制完整工作目录">
        <Copy size={13} aria-hidden />
      </button>
    </span>
  );
}

async function copy(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

function hhmm(at: number): string {
  const date = new Date(at);
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
}
