import * as assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { compileFunction } from 'node:vm';
import * as icons from 'lucide-react';
import * as React from 'react';
import * as jsxRuntime from 'react/jsx-runtime';
import { renderToStaticMarkup } from 'react-dom/server';
import * as ts from 'typescript';
import { FeedbackProvider, useFeedback } from '../../components/feedback/FeedbackProvider';
import { useOperationFeedback } from '../../components/feedback/use-operation-feedback';
import * as atoms from '../../components/enterprise/atoms';
import { EmployeeFace } from '../../components/enterprise/EmployeeFace';
import { WorkScriptJobs } from '../../components/enterprise/WorkScriptJobs';
import { ArrangementSteps } from '../../components/enterprise/arrange/ArrangementSteps';
import { ArrangementTranscriptView } from '../../components/enterprise/arrange/ArrangementTranscript';
import { buildArrangementTranscript } from '../../features/enterprise/arrangement-transcript';
import { MediaArtifactsPanel } from '../../components/workspace/MediaArtifactsPanel';
import { IMAGE_MISSING_TARGET_MESSAGE } from '../../shared/media-failure';
import * as mediaRetry from '../../shared/media-retry';
import * as cloudDocumentResult from '../../shared/cloud-document-result';
import { ArrangementMediaPanel, savedArrangementImages } from '../../components/workspace/ArrangementMediaPanel';
import { DocumentPreviewButton } from '../../components/workspace/DocumentPreviewButton';
import { ResultFileOpenMenu } from '../../components/workspace/ResultFileOpenMenu';
import { ResultFileVideoDetails } from '../../components/workspace/ResultFileVideoDetails';
import { supportsDocumentPreview } from '../../shared/document-preview';
import { SaveWordCopyButton } from '../../components/workspace/SaveWordCopyButton';
import { useResultFilePreview } from '../../features/enterprise/use-result-file-preview';
import * as contentCopy from '../../components/ContentCopyMenu';
import * as fileMenuActions from '../../components/workspace/file-menu-actions';
import * as resultFiles from '../../shared/result-files';
import type { WorkItem } from '../../features/enterprise/types';
import { buildWorkItem } from '../../features/enterprise/work-mapping';
import type { ClientTask } from '../../shared/types';
import type { EnterpriseWorkspace } from '../../features/enterprise/useEnterpriseWorkspace';
import * as workProcess from '../../features/enterprise/work-process';
import * as vocabulary from '../../features/enterprise/vocabulary';
import * as generalAssistant from '../../features/enterprise/general-assistant';
import * as workSkillModel from '../../features/enterprise/work-skills';
import { InlineFileApproval, InlineFileApprovals, isInlineFileApproval } from '../../components/enterprise/InlineFileApproval';
import { ORIGINAL_DOCUMENT_REPLACE_TOOL } from '../../shared/python-tool';
import { ScheduledOperationResults } from '../../components/enterprise/scheduled/ScheduledOperationResults';
import { ScheduledAssessment } from '../../components/enterprise/scheduled/ScheduledAssessment';
import { ScheduledFollowupSource } from '../../components/enterprise/scheduled/ScheduledResultFollowup';
import * as scheduledTaskModel from '../../features/enterprise/scheduled-task-model';
import type { ScheduledOccurrence } from '../../shared/scheduled-tasks';

let scheduledRecord: (Pick<ScheduledOccurrence, 'id' | 'definitionId' | 'taskId' | 'status' | 'finishedAt' | 'error' | 'operations'> & { plan: Pick<ScheduledOccurrence['plan'], 'assessmentItems'> }) | undefined;

const cardFilename = fileURLToPath(new URL('../../components/workspace/ResultFileCard.tsx', import.meta.url));
const cardSource = ts.transpileModule(readFileSync(cardFilename, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX } }).outputText;
const cardModule = { exports: {} };
const cardDependencies: Record<string, unknown> = { react: React, 'react/jsx-runtime': jsxRuntime, 'lucide-react': icons,
  '../../features/enterprise/use-result-file-preview': { useResultFilePreview }, './DocumentPreviewButton': { DocumentPreviewButton },
  './ResultFileOpenMenu': { ResultFileOpenMenu }, './ResultFileVideoDetails': { ResultFileVideoDetails }, '../../shared/document-preview': { supportsDocumentPreview },
  './SaveWordCopyButton': { SaveWordCopyButton }, '../ContentCopyMenu': contentCopy,
  '../feedback/FeedbackProvider': { useFeedback },
  './file-menu-actions': fileMenuActions,
  '../../shared/result-files': resultFiles, './result-file-card.css': {} };
compileFunction(cardSource, ['require', 'exports', 'module'], { filename: cardFilename })((id: string) => { assert.ok(Object.hasOwn(cardDependencies, id), `unexpected card import: ${id}`); return cardDependencies[id] }, cardModule.exports, cardModule);
const { ResultFileCard, ResultFileMedia, resultFileRequest } = cardModule.exports as typeof import('../../components/workspace/ResultFileCard');

// Isolate CSS drawers and the browser-only motion hook; render the real page and media panel.
const dependencies: Record<string, unknown> = {
  'lucide-react': icons,
  react: React,
  'react/jsx-runtime': jsxRuntime,
  '../../components/enterprise/atoms': atoms,
  '../../components/enterprise/EmployeeFace': { EmployeeFace },
  '../../components/enterprise/arrange/ArrangementSteps': { ArrangementSteps },
  '../../components/enterprise/arrange/ArrangementTranscript': { ArrangementTranscript: (props: React.ComponentProps<typeof ArrangementTranscriptView>) =>
    React.createElement(ArrangementTranscriptView, { ...props, nodes: buildArrangementTranscript(props.work.steps, []) }) },
  '../../components/enterprise/arrange/ArrangementDiscussion': { ArrangementDiscussion: ({ execution }: { execution: React.ReactNode }) =>
    React.createElement('section', { 'aria-label': '编排会话' }, execution) },
  '../../components/enterprise/WorkPlanDrawer': { WorkPlanDrawer: () => null },
  '../../components/enterprise/WorkTalkDrawer': { WorkConversation: ({ beforeComposer }: { beforeComposer?: React.ReactNode }) => beforeComposer ?? null, WorkTalkDrawer: () => null },
  '../../components/enterprise/WorkScriptJobs': { WorkScriptJobs },
  '../../components/enterprise/BrowserWorkspace': { useBrowserWorkspace: () => ({ available: false }), BrowserWorkspacePanel: () => null },
  '../../components/enterprise/WechatConversationAttachments': { WechatConversationAttachments: () => null },
  '../../components/enterprise/IconHint': { IconHint: ({ children, label }: { children: React.ReactNode; label: string }) => React.createElement('span', { 'data-hint': label }, children) },
  '../../components/enterprise/WorkIndicators': { WorkStatusIcon: ({ work }: { work: WorkItem }) => <span data-work-status={work.status} />, WorkTypeTag: () => null },
  '../../components/enterprise/WorkSkills': { WorkSkills: () => null },
  '../../components/enterprise/InlineFileApproval': { InlineFileApproval: () => null },
  '../../components/workspace/MediaArtifactsPanel': { MediaArtifactsPanel },
  '../../shared/media-retry': mediaRetry,
  '../../shared/cloud-document-result': cloudDocumentResult,
  '../../components/workspace/ArrangementMediaPanel': { ArrangementMediaPanel, savedArrangementImages },
  '../../components/workspace/DocumentPreviewButton': { DocumentPreviewButton },
  '../../components/workspace/ResultFileCard': { ResultFileCard },
  '../../components/workspace/file-menu-actions': fileMenuActions,
  '../../components/enterprise/attachments/FileMentionPicker': { FileMentionChips: () => null, FileMentionPicker: () => null },
  '../../components/enterprise/attachments/FileMentionEditor': { FileMentionEditor: React.forwardRef<HTMLTextAreaElement, React.ComponentPropsWithoutRef<'textarea'> & { mention: unknown }>(({ mention: _mention, ...props }, ref) => React.createElement('textarea', { ...props, ref })) },
  '../../components/enterprise/attachments/use-text-reference-composer': { useTextReferenceComposer: () => ({ mention: {} }) },
  '../../components/feedback/use-operation-feedback': { useOperationFeedback },
  '../../features/enterprise/use-scheduled-tasks': { useScheduledTasks: () => ({ data: scheduledRecord ? { occurrences: [scheduledRecord], definitions: [] } : null, taskCommands: new Map(), error: null, loading: !scheduledRecord }) },
  '../../features/enterprise/scheduled-task-model': scheduledTaskModel,
  '../../components/enterprise/scheduled/ScheduledAssessment': { ScheduledAssessment },
  '../../components/enterprise/scheduled/ScheduledResultFollowup': { ScheduledFollowupSource },
  '../../components/enterprise/scheduled/ScheduledFollowupComposer': {
    ScheduledFollowupComposer: () => React.createElement('textarea', { 'aria-label': '对本次产物的修改意见' }) },
  '../../features/enterprise/work-process': workProcess,
  '../../features/enterprise/use-reduced-motion': { usePrefersReducedMotion: () => false },
  '../../features/enterprise/vocabulary': vocabulary,
  '../../styles/work-detail.css': {},
  '../../features/enterprise/general-assistant': generalAssistant,
};
const filename = fileURLToPath(new URL('./WorkDetailPage.tsx', import.meta.url));
const compiled = ts.transpileModule(readFileSync(filename, 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
  fileName: filename,
}).outputText;
const pageModule = { exports: {} };
const requireStub = (id: string): unknown => {
  assert.ok(Object.hasOwn(dependencies, id), `unexpected runtime import: ${id}`);
  return dependencies[id];
};
compileFunction(compiled, ['require', 'exports', 'module'], { filename })(requireStub, pageModule.exports, pageModule);
const { WorkDetailPage } = pageModule.exports as typeof import('./WorkDetailPage');

const work: WorkItem = {
  id: 'work-media', title: '商品图片', goal: '制作商品图片', kind: 'conversation',
  workType: { state: 'resolved', kind: 'conversation' }, status: 'completed', progress: 100,
  currentEmployeeId: 'employee-a', currentEmployeeName: '电商员工', steps: [], nextUserAction: null,
  createdAt: 1, startedAt: 1, completedAt: 2, updatedAt: 2, isActive: false, participants: [], deliverables: [], timeline: [], messages: [], activities: [],
  sharedContext: { goal: '制作商品图片', confirmedInputs: [], previousResults: [], userNotes: [] },
  stopReason: null, workDir: null,
};

it('shows scheduled exceptions before collapsed successes without inventing missing historical details', () => {
  const previousReact = Reflect.get(globalThis, 'React');
  Object.defineProperty(globalThis, 'React', { configurable: true, value: React });
  try {
    const genericSuccesses: NonNullable<ScheduledOccurrence['operations']> = [
      { key: '4'.repeat(64), tool: 'dingtalk_execute', status: 'succeeded' },
      { key: '5'.repeat(64), tool: 'qqmail_execute', status: 'succeeded' },
    ];
    assert.equal(renderToStaticMarkup(<ScheduledOperationResults run={{ status: 'completed', operations: genericSuccesses }} />), '');
    const uncertain = renderToStaticMarkup(<ScheduledOperationResults run={{ status: 'completed', operations: [
      { key: 'a', tool: 'qqmail_execute', status: 'unknown', reason: 'submission-uncertain' },
      { key: 'b', tool: 'wechat_send', status: 'submitting' },
      { key: 'c', tool: 'mail_assistant_execute', status: 'failed', reason: 'receipt-unverified' },
      { key: 'd', tool: 'wechat_send', status: 'not-executed', reason: 'previous-submission-uncertain' },
    ] }} />);
    assert.equal(uncertain, '');
    const submitted = renderToStaticMarkup(<ScheduledOperationResults run={{ status: 'completed', operations: [
      { key: 'a', tool: 'wechat_send', status: 'failed', wechatItem: 'same', reason: 'platform-rejected' },
      { key: 'b', tool: 'wechat_send', status: 'succeeded', wechatItem: 'same', delivery: { action: 'send', target: 'chat', confirmation: 'submitted' } },
    ] }} />);
    assert.match(submitted, />已提交</);
    assert.doesNotMatch(submitted, /待核|失败|送达/);
    const html = renderToStaticMarkup(<ScheduledOperationResults run={{ status: 'failed', operations: [...genericSuccesses,
      { key: '1'.repeat(64), tool: 'dingtalk_execute', status: 'succeeded', dingTalkAction: 'aitable field list' },
      { key: '2'.repeat(64), tool: 'dingtalk_execute', status: 'failed', dingTalkAction: 'aitable record group-stats', reason: 'resource-not-found' },
      { key: '3'.repeat(64), tool: 'dingtalk_execute', status: 'failed', reason: 'platform-rejected' },
      { key: '6'.repeat(64), tool: 'scheduled_file_publish', status: 'succeeded', target: '销售报告.md' },
    ] }} />);
    assert.match(html, /<li value="4"><strong>钉钉 · 按组统计记录.*钉钉未找到目标资源/);
    assert.match(html, /<li value="5">.*未记录具体钉钉动作.*未记录更具体的原因/);
    assert.match(html, /<details class="ent-sch-operation-successes"><summary>成功操作（2 项）<\/summary>.*<li value="3"><strong>钉钉 · 列出字段.*<li value="6">.*销售报告\.md.*已交付/);
    assert.doesNotMatch(html, /<li value="[12]">/);
    assert.ok(html.indexOf('按组统计记录') < html.indexOf('成功操作'));
  } finally { Object.defineProperty(globalThis, 'React', { configurable: true, value: previousReact }); }
});

it('keeps original selection inline but sends write approvals to the dialog', () => {
  const input = { path: 'C:/docs/report.docx' };
  const request = { taskId: work.id, requestId: 'file-approval', runId: 'run', subscriptionId: 'sub', timestamp: 1, toolName: 'file_select_original', input };
  const render = (toolName: string, taskId = work.id) => renderToStaticMarkup(<InlineFileApprovals.Provider value={{ requests: [{ ...request, toolName, taskId }], resolve() {} }}>
    <InlineFileApproval taskId={work.id} />
  </InlineFileApprovals.Provider>);
  assert.equal(isInlineFileApproval(request.toolName), true);
  assert.match(render(request.toolName), /请选择要访问的原文件.*C:\/docs\/report\.docx/);
  assert.equal(render(request.toolName, 'other-task'), '');
  for (const toolName of ['file_edit_once', 'file_save_as', ORIGINAL_DOCUMENT_REPLACE_TOOL]) {
    assert.equal(isInlineFileApproval(toolName), false);
    assert.equal(render(toolName), '');
  }
});

it('renders archived compact skill labels while leaving current-library loading disabled', () => {
  const skillFilename = fileURLToPath(new URL('../../components/enterprise/WorkSkills.tsx', import.meta.url));
  const skillSource = ts.transpileModule(readFileSync(skillFilename, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
  }).outputText;
  let libraryEnabled: boolean | undefined;
  const skillDependencies: Record<string, unknown> = {
    react: React, 'react/jsx-runtime': jsxRuntime, 'lucide-react': icons,
    '../../features/enterprise/work-skills': workSkillModel,
    '../../features/enterprise/use-arrangement-transcript': { useArrangementTranscript: () => ({
      events: [
        { taskId: work.id, runId: 'run', sequence: 1, type: 'tool_execution_start', occurredAt: 1,
          data: { toolId: 'read-a', toolName: 'read', skillPath: '/runtime/skills-v2/hash/opaque/SKILL.md',
            skillDetails: { name: '促销机制设计', description: '设计套装优惠' } } },
        { taskId: work.id, runId: 'run', sequence: 2, type: 'tool_execution_end', occurredAt: 2,
          data: { toolId: 'read-a', toolName: 'read', success: true } },
      ], loading: false, error: null, reload: () => {},
    }) },
    '../../features/enterprise/use-skill-library': { useSkillLibrary: (_key: string, enabled: boolean) => {
      libraryEnabled = enabled;
      return { skills: [], skillsLoading: true, skillsError: 'Stale library error', skillsRetrySeconds: 30 };
    } },
  };
  const skillModule = { exports: {} };
  compileFunction(skillSource, ['require', 'exports', 'module'], { filename: skillFilename })((id: string) => {
    assert.ok(Object.hasOwn(skillDependencies, id)); return skillDependencies[id];
  }, skillModule.exports, skillModule);
  const { WorkSkills } = skillModule.exports as typeof import('../../components/enterprise/WorkSkills');
  const markup = renderToStaticMarkup(React.createElement(WorkSkills, { work, scopeKey: 'scope', visible: true }));
  assert.equal(libraryEnabled, false);
  assert.match(markup, /促销机制设计/);
  assert.match(markup, /设计套装优惠/);
  assert.match(markup, /已读取 1 次/);
  assert.doesNotMatch(markup, /暂不可用|正在读取技能|Stale library error|disabled/);
});

function renderDetail(item: WorkItem, overrides: Partial<EnterpriseWorkspace> = {}): string {
  const workspace = { works: [item], employees: [], myEmployees: [], busy: false, canGoBack: false, ...overrides } as unknown as EnterpriseWorkspace;
  const previousReact = Reflect.get(globalThis, 'React');
  Object.defineProperty(globalThis, 'React', { configurable: true, value: React });
  try {
    return renderToStaticMarkup(React.createElement(FeedbackProvider, null, React.createElement(WorkDetailPage, { workspace, workId: item.id })));
  } finally {
    if (previousReact === undefined) Reflect.deleteProperty(globalThis, 'React');
    else Object.defineProperty(globalThis, 'React', { configurable: true, value: previousReact });
  }
}

it('keeps script jobs in the process panel without a status strip above the conversation composer', () => {
  const html = renderDetail({ ...work, backgroundSummary: { active: 0, queued: 0, collecting: 0, needsReview: 1 },
    scriptJobs: [{ jobId: 'job', taskId: work.id, runId: 'run', engine: 'python', purpose: '生成验收报告',
      state: 'unknown', background: true, createdAt: 1, endedAt: 2, version: 1 }] });
  assert.doesNotMatch(html, /ent-script-job-status|查看进度|1 项待核实/);
  assert.match(html, /aria-label="查看工作过程"/);
  assert.match(html, /aria-label="工作过程"[^>]*>.*aria-label="后台脚本任务".*data-tone="attention">待核实<\/span><span>Python<\/span>/);
});

it('returns directly to a new conversation regardless of work type or navigation history', () => {
  for (const canGoBack of [true, false]) {
    for (const kind of ['conversation', 'flow'] as const) {
      const replacements: unknown[] = [];
      const mounted = mountDetail({ ...work, kind, workType: { state: 'resolved', kind: kind === 'flow' ? 'arrangement' : 'conversation' } }, {
        canGoBack,
        replaceRoute: route => { replacements.push(route); },
        goBack: () => assert.fail('must not revisit navigation history'),
        navigate: () => assert.fail('must not append navigation history'),
        stopWork: async () => assert.fail('must not stop the work'),
        deleteWork: async () => assert.fail('must not delete the work'),
      });
      try {
        const button = mounted.find(element => element.type === 'button' && element.props.className === 'ent-wk-back');
        (button.props.onClick as () => void)();
        assert.deepEqual(replacements, [{ name: 'arrange', mode: 'chat' }]);
      } finally { mounted.unmount(); }
    }
  }
});

it('renders actual image and video elements with direct media interaction', () => {
  const image = renderToStaticMarkup(React.createElement(ResultFileMedia, { preview: { url: 'sep-result://preview/image', mime: 'image/png', kind: 'image' }, name: 'mug.png', onZoom() {}, onError() {} }));
  assert.match(image, /<img[^>]+src="sep-result:\/\/preview\/image"/);
  assert.match(image, /aria-label="放大查看 mug.png"/);
  const video = renderToStaticMarkup(React.createElement(ResultFileMedia, { preview: { url: 'sep-result://preview/video', mime: 'video/mp4', kind: 'video' }, name: 'mug.mp4', onZoom() {}, onError() {} }));
  assert.match(video, /<video[^>]+controls=""[^>]+preload="auto"[^>]+playsinline=""/);
  assert.doesNotMatch(image + video, /预览图片|预览视频|复制路径/);
});

it('associates each final media file with its original delivery identity only once', () => {
  const file = { id: 'node-a:mug', name: 'mug.png', path: '/work/mug.png', note: '', nodeId: 'node-a', deliverableId: 'mug', format: 'png', sourceArtifact: { kind: 'image' as const, artifactId: 'asset-a', sha256: 'a'.repeat(64) } };
  assert.deepEqual(resultFileRequest('task-a', file), { taskId: 'task-a', nodeId: 'node-a', deliverableId: 'mug' });
  const html = renderDetail({ ...work, kind: 'flow', deliverables: [file] });
  assert.equal((html.match(/aria-label="产物 mug.png"/g) ?? []).length, 1);
  assert.match(html, /打开 mug.png 所在文件夹/);
  assert.match(html, /result-file-card-list/);
  assert.match(html, /aria-expanded="false" aria-label="预览图片：mug\.png"/);
  assert.doesNotMatch(html, /正在读取媒体|复制路径/);
});

it('embeds the execution record in the discussion for a regular arrangement', () => {
  const html = renderDetail({ ...work, kind: 'flow', workType: { state: 'resolved', kind: 'arrangement' } })
  assert.match(html, /aria-label="编排会话"/)
  const transcript = html.indexOf('aria-label="编排执行过程"')
  const discussion = html.indexOf('aria-label="编排会话"')
  assert.ok(discussion >= 0 && transcript > discussion)
  assert.match(html, /class="ent-arrangement-transcript embedded"/)
});

it('keeps pending media visible but removes delivery status after final acceptance including historical files', () => {
  const previousReact = Reflect.get(globalThis, 'React');
  Object.defineProperty(globalThis, 'React', { configurable: true, value: React });
  try {
  const media = [{ nodeId: 'node-a', nodeRunId: 'run-a', kind: 'image' as const, operation: 'generate' as const, phase: 'ready' as const, jobId: 'job-a', outputs: [{ artifactId: 'asset-a', status: 'saved' as const }], inputs: [], pendingActions: [] }];
  const pending = renderToStaticMarkup(React.createElement(ArrangementMediaPanel, { media, deliverables: [] }));
  const blocked = renderToStaticMarkup(React.createElement(ArrangementMediaPanel, {
    media: [{ ...media[0], phase: 'blocked', issue: '图片查询：请求超时' }], deliverables: [],
  }));
  assert.match(blocked, /交付受阻：图片查询：请求超时/);
  assert.match(pending, /正在整理交付/);
  const done = renderToStaticMarkup(React.createElement(ArrangementMediaPanel, { media, deliverables: [{ id: 'final', nodeId: 'node-a', name: 'mug.png', path: '/work/mug.png', note: '' }] }));
  assert.equal(done, '');
  assert.equal(renderToStaticMarkup(React.createElement(ArrangementMediaPanel, { media: [{ ...media[0], outputs: [] }], deliverables: [] })), '');
  } finally {
    if (previousReact === undefined) Reflect.deleteProperty(globalThis, 'React');
    else Object.defineProperty(globalThis, 'React', { configurable: true, value: previousReact });
  }
});

it('keeps real media failures visible even when a closed execution has saved images', () => {
  const previousReact = Reflect.get(globalThis, 'React');
  Object.defineProperty(globalThis, 'React', { configurable: true, value: React });
  try {
    const summary = { nodeId: 'image', nodeRunId: 'node-run', kind: 'image', operation: 'generate', phase: 'blocked', jobId: 'job',
      inputs: [], pendingActions: [], outputs: [{ artifactId: 'asset', status: 'saved', mime: 'image/png' }] } as const;
    const media = { ...summary, inputs: [], pendingActions: [], outputs: [...summary.outputs] };
    const render = (item: React.ComponentProps<typeof ArrangementMediaPanel>['media'][number]) =>
      renderToStaticMarkup(React.createElement(ArrangementMediaPanel, { media: [item], deliverables: [], closed: true }));
    assert.equal(render(media), '');
    assert.match(render({ ...media, issue: '部分图片生成失败' }), /交付受阻：部分图片生成失败/);
    assert.match(render({ ...media, outputs: [...media.outputs, { artifactId: 'missing', status: 'missing' }] }), /交付受阻/);
    assert.match(render({ ...media, pendingActions: ['retry-save'] }), /交付受阻/);
    assert.doesNotMatch(render({ ...media, phase: 'awaiting-approval', outputs: [] }), /等待确认/);
    assert.deepEqual(savedArrangementImages([media, media], []).map(file => file.id), ['asset']);
    assert.deepEqual(savedArrangementImages([media], [{ id: 'node:final', name: 'final.png', path: '/work/final.png', note: '',
      sourceArtifact: { kind: 'image', artifactId: 'asset', sha256: 'a'.repeat(64) } }]), []);
  } finally { Object.defineProperty(globalThis, 'React', { configurable: true, value: previousReact }); }
});

it('does not show a second confirmation for tool approval, but preserves workflow checkpoints', () => {
  assert.doesNotMatch(renderDetail({ ...work, kind: 'conversation', status: 'waiting-user', nextUserAction: '等待处理操作审批' }), /确认，继续/)
  assert.match(renderDetail({ ...work, kind: 'flow', status: 'waiting-user',
    arrangementExecution: { activeRunId: null, status: 'waiting-user', updatedAt: 3,
      nodes: [{ nodeId: 'video', status: 'completed', finalFiles: [], pendingConfirmation: true }] } }), /确认，继续/)
})

it('renders a media question and an empty reply form instead of an approval action', () => {
  const html = renderDetail({ ...work, kind: 'flow', status: 'waiting-user',
    arrangementExecution: { activeRunId: null, status: 'waiting-user', updatedAt: 3,
      nodes: [{ nodeId: 'video', status: 'interrupted', finalFiles: [], inputRequest: {
        requestId: 'question-a', kind: 'media-spec', question: '需要多长的视频？', requirements: [{ id: 'video', specRevision: 1 }],
      } }] } })
  assert.match(html, /需要多长的视频？/)
  assert.match(html, /<textarea[^>]*><\/textarea>/)
  assert.match(html, /提交补充并继续/)
  assert.doesNotMatch(html, /确认，继续/)
})

it('shows each missing employee alongside parallel questions and application status', () => {
  const execution: NonNullable<WorkItem['arrangementExecution']> = { activeRunId: null, status: 'waiting-user', updatedAt: 3,
    nodes: [{ nodeId: 'missing', status: 'waiting-employee', finalFiles: [], employeeReplacement: {
      nodeId: 'missing', originalSubscriptionId: 'old', reason: '原员工已不可用', status: 'waiting', updatedAt: 3,
      candidates: [{ stepId: 'missing', employeeId: 'new', subscriptionId: null, source: 'platform', name: '市场分析员工',
        rationale: '具备市场分析技能', canExecute: false, canApply: true }],
    } }, { nodeId: 'video', status: 'interrupted', finalFiles: [], inputRequest: {
      requestId: 'question-a', kind: 'media-spec', question: '需要多长的视频？', requirements: [],
    } }] }
  const item: WorkItem = { ...work, kind: 'flow', status: 'waiting-user', arrangementExecution: execution }
  const html = renderDetail(item)
  assert.match(html, /市场分析员工/)
  assert.match(html, /申请员工/)
  assert.match(html, /重新查找/)
  assert.match(html, /提交补充并继续/)
  execution.nodes[0]!.employeeReplacement!.accessRequests = [{ requestId: 'req', stepId: 'missing', employeeId: 'new', subscriptionId: null,
    source: 'platform', name: '市场分析员工', status: 'PENDING', requestedCapabilities: [], createdAt: '2026-11-02', updatedAt: '2026-11-02' }]
  assert.match(renderDetail(item), /已申请，等待审批/)
  assert.doesNotMatch(renderDetail(item), />申请员工</)
})

it('keeps parallel questions available only while the arrangement can accept replies', () => {
  const inputRequest = { requestId: 'question-a', kind: 'media-spec' as const, question: '需要多长的视频？', requirements: [] }
  const pending = { ...work, kind: 'flow' as const, status: 'running' as const,
    arrangementExecution: { activeRunId: 'run', status: 'running' as const, updatedAt: 3,
      nodes: [{ nodeId: 'video', status: 'interrupted' as const, finalFiles: [], inputRequest },
        { nodeId: 'peer', status: 'running' as const, finalFiles: [] }] } }
  assert.match(renderDetail(pending), /提交补充并继续/)
  for (const status of ['paused', 'failed', 'completed'] as const) {
    const html = renderDetail({ ...pending, status })
    assert.doesNotMatch(html, /提交补充并继续|<textarea/)
    if (status === 'paused') assert.match(html, /这项工作已终止/)
    if (status === 'failed') assert.match(html, /任务执行失败/)
  }
  for (const status of ['stopped', 'interrupted', 'completed', 'failed'] as const) {
    const html = renderDetail({ ...pending, arrangementExecution: { ...pending.arrangementExecution, status } })
    assert.doesNotMatch(html, /提交补充并继续|<textarea/)
  }
  const stoppedNode = renderDetail({ ...pending, arrangementExecution: { ...pending.arrangementExecution,
    nodes: [{ ...pending.arrangementExecution.nodes[0]!, status: 'stopped' }] } })
  assert.doesNotMatch(stoppedNode, /提交补充并继续|<textarea/)
  assert.deepEqual(pending.arrangementExecution.nodes[0]?.inputRequest, inputRequest)
})

// Check handlers and effect ownership; native focus behavior still needs window verification.
function mountDetail(item: WorkItem = work, overrides: Partial<EnterpriseWorkspace> = {}) {
  const cells: unknown[] = [];
  const effects = new Map<number, { deps?: readonly unknown[]; cleanup?: () => void }>();
  let cursor = 0;
  let pending: Array<() => void> = [];
  const hooks = {
    ...React,
    useMemo: (factory: () => unknown) => factory(),
    useCallback: (callback: unknown) => callback,
    useRef: (initial: unknown) => { const index = cursor++; return cells[index] ??= { current: initial }; },
    useState: (initial: unknown) => {
      const index = cursor++;
      if (!(index in cells)) cells[index] = typeof initial === 'function' ? initial() : initial;
      return [cells[index], (next: unknown) => { cells[index] = typeof next === 'function' ? next(cells[index]) : next; }];
    },
    useEffect: (run: () => void | (() => void), deps?: readonly unknown[]) => {
      const index = cursor++;
      const previous = effects.get(index);
      if (previous?.deps && deps && deps.length === previous.deps.length && deps.every((value, i) => Object.is(value, previous.deps?.[i]))) return;
      pending.push(() => { previous?.cleanup?.(); effects.set(index, { deps, cleanup: run() || undefined }); });
    },
  };
  const loaded = { exports: {} };
  compileFunction(compiled, ['require', 'exports', 'module'], { filename })(
    (id: string) => id === 'react' ? hooks : id === '../../components/feedback/use-operation-feedback'
      ? { useOperationFeedback: () => ({ capture: () => ({ show() {} }) }) } : requireStub(id), loaded.exports, loaded,
  );
  const Page = (loaded.exports as typeof import('./WorkDetailPage')).WorkDetailPage;
  let navigated = false;
  const workspace = { works: [item], employees: [], myEmployees: [], busy: false,
    navigate: () => { navigated = true; }, ...overrides } as unknown as EnterpriseWorkspace;
  const root = Page({ workspace, workId: item.id });
  const renderBody = root.type as (props: unknown) => React.ReactElement;
  let elements: React.ReactElement<Record<string, unknown>>[] = [];
  const dialog = { open: false, showModal() { this.open = true; }, close() { this.open = false; },
    getBoundingClientRect: () => ({ left: 100, right: 860, top: 100, bottom: 700 }) };
  function find(predicate: (element: React.ReactElement<Record<string, unknown>>) => boolean) {
    const element = elements.find(predicate);
    assert.ok(element);
    return element;
  }
  function render() {
    cursor = 0; pending = []; elements = [];
    const visit = (nodes: React.ReactNode) => React.Children.forEach(nodes, child => {
      if (!React.isValidElement<Record<string, unknown>>(child)) return;
      elements.push(child); visit(child.props.children as React.ReactNode);
    });
    visit(renderBody(root.props));
    (Reflect.get(find(element => element.type === 'dialog'), 'ref') as { current: unknown }).current = dialog;
    (Reflect.get(find(element => element.props['aria-label'] === '关闭详情面板'), 'ref') as { current: unknown }).current = { focus() {} };
    pending.forEach(run => run());
  }
  render();
  return { render, dialog, find, navigated: () => navigated, unmount: () => effects.forEach(effect => effect.cleanup?.()) };
}

describe('compact failure notice', () => {
  it('uses the failure reason and icon-only retry for flow failures', () => {
    const html = renderDetail({ ...work, kind: 'flow', status: 'failed', stopReason: '视频服务暂时不可用' });
    assert.equal((html.match(/aria-label="任务失败"/g) ?? []).length, 1);
    assert.match(html, /class="ent-failure-reason" title="视频服务暂时不可用">视频服务暂时不可用<\/p>/);
    assert.match(html, /data-hint="重试任务"/);
    assert.match(html, /<button[^>]*aria-label="重试任务"[^>]*><svg/);
    assert.doesNotMatch(html, /重新试一次|中断原因：/);
  });

  it('retains the complete long reason and falls back to the next user action', () => {
    const reason = '视频提交超时，'.repeat(80);
    const failed = { ...work, kind: 'flow' as const, status: 'failed' as const };
    assert.match(renderDetail({ ...failed, stopReason: reason }), new RegExp(`title="${reason}"`));
    assert.match(renderDetail({ ...failed, nextUserAction: '请检查视频服务连接' }), /class="ent-failure-reason"[^>]*>请检查视频服务连接<\/p>/);
    assert.match(renderDetail(failed), /class="ent-failure-reason"[^>]*>任务执行失败<\/p>/);
  });

  it('combines failed nodes into one frame without a duplicate task-failure banner', () => {
    const flow: WorkItem = { ...work, kind: 'flow', status: 'failed', stopReason: '供应商连接超时',
      steps: ['video', 'audio'].map(id => ({ id, title: id, employeeId: 'employee-a', employeeName: '员工',
        input: '', output: '', dependsOn: [], needsConfirm: false, state: 'failed' })),
      arrangementExecution: { activeRunId: null, status: 'failed', updatedAt: 1,
        nodes: ['video', 'audio'].map(nodeId => ({ nodeId, status: 'failed', finalFiles: [] })) } };
    const html = renderDetail(flow);
    assert.equal((html.match(/class="ent-flow-act danger ent-failure-notice/g) ?? []).length, 1);
    assert.doesNotMatch(html, /aria-label="任务失败"|有节点执行失败|可单独重试失败节点|>重试 video</);
    for (const id of ['video', 'audio']) {
      assert.match(html, new RegExp(`title="${id}：供应商连接超时"`));
      assert.match(html, new RegExp(`aria-label="重试此节点：${id}"`));
      assert.match(html, new RegExp(`data-hint="重试任务：${id}"`));
    }
  });

  it('uses blocked media diagnostics for the matching failed node before the historical task reason', () => {
    const unknown = '图片提交结果尚未确认；请查询原任务，勿重复提交';
    const fallback = '历史任务摘要：图片或视频提交结果尚未确认';
    const media = { nodeId: 'poster', nodeRunId: 'run-a', kind: 'image' as const, operation: 'generate' as const,
      phase: 'blocked' as const, jobId: 'job-a', inputs: [], outputs: [], pendingActions: [], issue: IMAGE_MISSING_TARGET_MESSAGE };
    const flow: WorkItem = { ...work, kind: 'flow', status: 'failed', stopReason: fallback,
      arrangementExecution: { activeRunId: null, status: 'failed', updatedAt: 1,
        nodes: ['poster', 'unknown', 'other'].map(nodeId => ({ nodeId, status: 'failed', finalFiles: [] })),
        media: [{ ...media, nodeId: 'other', phase: 'ready', issue: '不属于阻塞的媒体提示' },
          { ...media, nodeId: 'unknown', jobId: 'job-unknown', issue: unknown }, media, { ...media, jobId: 'job-duplicate' }] } };
    const html = renderDetail(flow);
    assert.ok(html.includes(`title="poster：${IMAGE_MISSING_TARGET_MESSAGE}"`));
    assert.ok(html.includes(`title="unknown：${unknown}"`));
    assert.ok(html.includes(`title="other：${fallback}"`));
    assert.doesNotMatch(html, /title="poster：历史任务摘要|title="other：不属于阻塞的媒体提示/);
  });

  it('preserves task and node retry targets and disables retry while busy', () => {
    const calls: unknown[][] = [];
    const retryWork = async (...args: unknown[]) => { calls.push(args); };
    for (const kind of ['conversation', 'flow'] as const) {
      const item: WorkItem = { ...work, kind, status: 'failed', arrangementExecution: kind === 'flow'
        ? { activeRunId: null, status: 'failed', updatedAt: 1, nodes: [{ nodeId: 'video', status: 'failed', finalFiles: [] }] }
        : undefined };
      const mounted = mountDetail(item, { retryWork, busy: true });
      if (kind === 'conversation') {
        const media = mounted.find(element => element.type === MediaArtifactsPanel);
        (media.props.onSummary as (value: unknown) => void)({ images: 0, videos: 0, error: null, retryState: 'clear' });
        mounted.render();
      }
      const actions = mounted.find(element => typeof element.type === 'function' && element.type.name === (kind === 'flow' ? 'FailedNodeActions' : 'NeedsYou'));
      const buttons: React.ReactElement<Record<string, unknown>>[] = [];
      const visit = (nodes: React.ReactNode) => React.Children.forEach(nodes, child => {
        if (!React.isValidElement<Record<string, unknown>>(child)) return;
        if (typeof child.type === 'function' && ['NeedsYou', 'FailedNodeActions', 'FailureRetryRow'].includes(child.type.name)) {
          visit((child.type as (props: unknown) => React.ReactNode)(child.props));
          return;
        }
        if (child.type === 'button') buttons.push(child);
        visit(child.props.children as React.ReactNode);
      });
      visit(actions);
      assert.equal(buttons.length, 1);
      assert.equal(buttons[0]!.props.disabled, true);
      (buttons[0]!.props.onClick as () => void)();
      assert.deepEqual(calls.at(-1), kind === 'flow' ? [work.id, 'video'] : [work.id]);
      mounted.unmount();
    }
  });

  it('hides replay while media state is unverified and links unconfirmed submissions to the results panel', () => {
    const item: WorkItem = { ...work, status: 'failed', stopReason: '工作运行失败，请重试' };
    assert.match(renderDetail(item), /正在核实媒体任务状态/);
    assert.doesNotMatch(renderDetail(item), /请重试|aria-label="重试任务"/);
    const mounted = mountDetail(item);
    const notice = () => {
      const action = mounted.find(element => typeof element.type === 'function' && element.type.name === 'NeedsYou');
      return (action.type as (props: unknown) => React.ReactElement | null)(action.props);
    };
    for (const retryState of ['unavailable', 'unconfirmed'] as const) {
      const media = mounted.find(element => element.type === MediaArtifactsPanel);
      (media.props.onSummary as (value: unknown) => void)({ images: 1, videos: 0, error: '媒体异常', retryState });
      mounted.render();
      const html = renderToStaticMarkup(notice());
      assert.match(html, /请勿重复提交|勿重复提交/);
      assert.doesNotMatch(html, /请重试|重试任务/);
      const action = React.Children.toArray((notice()?.props as { children: React.ReactNode }).children)
        .find((child): child is React.ReactElement<{ onClick: () => void }> => React.isValidElement(child) && child.type === 'button');
      assert.ok(action);
      action.props.onClick();
      mounted.render();
      assert.equal(mounted.dialog.open, true);
      (mounted.find(element => element.props['aria-label'] === '关闭详情面板').props.onClick as () => void)();
      mounted.render();
    }
    const conversation = mounted.find(element => typeof element.props.onSkippedChange === 'function');
    (conversation.props.onSkippedChange as (value: boolean) => void)(true);
    mounted.render();
    assert.match(renderToStaticMarkup(notice()), /查看原任务/);
    const media = mounted.find(element => element.type === MediaArtifactsPanel);
    (media.props.onSummary as (value: unknown) => void)({ images: 1, videos: 0, error: null, retryState: 'clear' });
    mounted.render();
    assert.equal(notice(), null);
    mounted.unmount();
  });
});

describe('WorkDetailPage media entry', () => {
  it('shows a pending task as waiting to start, not running time', () => {
    const pending = { ...work, status: 'arranging' as const, isActive: false, createdAt: Date.now() - 7 * 24 * 60 * 60 * 1000, updatedAt: Date.now(), startedAt: null, completedAt: null }
    const html = renderDetail(pending)
    assert.match(html, /排队等待/)
    assert.doesNotMatch(html, /已运行/)
    assert.match(html, />尚未开始</)
  })

  it('does not use an older run start as the current duration while a retry is pending', () => {
    const pendingRetry = { ...work, status: 'arranging' as const, isActive: false, createdAt: 1, startedAt: null, completedAt: null,
      lastRunId: 'run-old', lastRunStartedAt: 2, lastRunEndedAt: 3, updatedAt: 3 }
    const html = renderDetail(pendingRetry)
    assert.match(html, />尚未开始</)
    assert.doesNotMatch(html, /本轮已运行/)
  })

  it('shows the queue state when a run is admitted but has not reached a worker', () => {
    const queued = { ...work, status: 'arranging' as const, isActive: true, queuedAt: Date.now() - 5_000, currentRunStartedAt: null,
      createdAt: 1, startedAt: 1, completedAt: null, lastRunId: 'run-old', lastRunStartedAt: 2 }
    const html = renderDetail(queued)
    assert.match(html, /正在排队/)
    assert.match(html, /排队等待/)
    assert.doesNotMatch(html, /本轮已运行/)
  })

  it('keeps the results inspector closed until requested', () => {
    const html = renderDetail(work);
    assert.match(html, /查看产出结果/);
    assert.match(html, /aria-label="工作对话"/);
    assert.doesNotMatch(html, /aria-label="图片创作与成果"/);
    assert.match(html, /<dialog[^>]+class="ent-wk-inspector"/);
    assert.doesNotMatch(html, /<dialog[^>]*\bopen(?:=|[ >])/);
    assert.doesNotMatch(html, /分享|把这项工作的摘要复制到剪贴板/);
  });

  it('opens every detail as a modal without navigation and keeps the media controller mounted', () => {
    const page = mountDetail();
    for (const label of ['查看产出结果', '查看工作过程', '查看工作信息', '查看使用技能']) {
      (page.find(element => element.props['aria-label'] === label).props.onClick as () => void)();
      page.render();
      assert.equal(page.dialog.open, true);
      assert.equal(page.navigated(), false);
      const media = page.find(element => element.type === MediaArtifactsPanel);
      assert.equal(media.props.visible, label === '查看产出结果');
      assert.equal(media.props.presentation, 'results');
      (page.find(element => element.props['aria-label'] === '关闭详情面板').props.onClick as () => void)();
      page.render();
      assert.equal(page.dialog.open, false);
    }
    page.unmount();
  });

  it('passes registered output identities to result cards for conversations and arrangements', () => {
    const conversationFile = { id: `${work.id}-file-0`, name: 'report.zip', path: 'C:\\work\\report.zip', note: '' };
    const conversationPage = mountDetail({ ...work, deliverables: [conversationFile] });
    const conversationCard = conversationPage.find(element => element.type === ResultFileCard);
    assert.equal(conversationCard.props.taskId, work.id);
    assert.equal(conversationCard.props.file, conversationFile);
    assert.deepEqual(resultFileRequest(work.id, conversationCard.props.file), { taskId: work.id, fileId: conversationFile.id });
    conversationPage.unmount();

    const arrangementFile = { id: 'node-a:report', name: 'report.docx', path: 'C:\\work\\report.docx', note: '', nodeId: 'node-a', deliverableId: 'report' };
    const arrangementPage = mountDetail({ ...work, kind: 'flow', deliverables: [arrangementFile] });
    const arrangementCard = arrangementPage.find(element => element.type === ResultFileCard);
    assert.equal(arrangementCard.props.taskId, work.id);
    assert.equal(arrangementCard.props.file, arrangementFile);
    assert.deepEqual(resultFileRequest(work.id, arrangementCard.props.file), { taskId: work.id, nodeId: 'node-a', deliverableId: 'report' });
    arrangementPage.unmount();
  });

  it('ignores nested preview cancellation and inside clicks, and closes on its own Escape or backdrop', () => {
    const page = mountDetail();
    const open = () => { (page.find(element => element.props['aria-label'] === '查看工作过程').props.onClick as () => void)(); page.render(); };
    const props = () => page.find(element => element.type === 'dialog').props;
    open();
    let prevented = false;
    const cancel = () => { prevented = true; };
    (props().onCancel as (event: unknown) => void)({ target: {}, currentTarget: page.dialog, preventDefault: cancel });
    (props().onClick as (event: unknown) => void)({ target: page.dialog, currentTarget: page.dialog, clientX: 150, clientY: 150 });
    page.render();
    assert.equal(prevented, false);
    assert.equal(page.dialog.open, true);
    (props().onCancel as (event: unknown) => void)({ target: page.dialog, currentTarget: page.dialog, preventDefault: cancel });
    page.render();
    assert.equal(prevented, true);
    assert.equal(page.dialog.open, false);
    open();
    (props().onClick as (event: unknown) => void)({ target: page.dialog, currentTarget: page.dialog, clientX: 20, clientY: 20 });
    page.render();
    assert.equal(page.dialog.open, false);
    open(); page.unmount();
    assert.equal(page.dialog.open, false);
  });

  it('does not infer type-specific operations while authoritative classification is unavailable', () => {
    for (const state of ['loading', 'unavailable'] as const) {
      const html = renderDetail({ ...work, workType: { state } });
      assert.match(html, /工作类型/);
      assert.doesNotMatch(html, /aria-label="(?:工作对话|编排会话)"/);
      assert.doesNotMatch(html, /查看产出结果/);
      if (state === 'unavailable') assert.match(html, /重新读取工作类型/);
    }
  });

  it('opens a scheduled record without mounting the chat queue, even with stale conversation classification', () => {
    const task: ClientTask = {
      id: 'scheduled-work', title: 'Create a file', prompt: 'Create a file', status: 'pending', workDir: null,
      createdAt: 1, startedAt: null, completedAt: null, error: null, files: [], logs: [],
      ownerId: 'member', ownerEnterpriseId: 'enterprise', subscriptionId: 'employee', activeRunId: null,
      scheduledOrigin: { definitionId: 'schedule', occurrenceId: 'occurrence' },
    };
    const pending = buildWorkItem({ task, employees: [] });
    const completed = buildWorkItem({ task: { ...task, status: 'completed', startedAt: 1, completedAt: 2,
      workType: { state: 'resolved', kind: 'conversation' }, files: ['deliverables/20261120-1659.txt'] }, employees: [] });
    for (const item of [pending, completed]) {
      assert.deepEqual(item.workType, { state: 'resolved', kind: 'arrangement' });
      const html = renderDetail(item);
      assert.doesNotMatch(html, /aria-label="工作对话"/);
      assert.match(html, /查看产出结果/);
    }
    assert.match(renderDetail(completed), /20261120-1659\.txt/);
  });

  it('shows an inline composer only for the matching completed occurrence with or without registered deliverables', () => {
    const source: WorkItem = {
      ...work, kind: 'flow', workType: { state: 'resolved', kind: 'arrangement' },
      scheduledOrigin: { definitionId: 'schedule', occurrenceId: 'occurrence' },
      deliverables: [{ id: 'node:report', name: '日报.md', path: 'reports/日报.md', note: '', nodeId: 'node', deliverableId: 'report', category: 'final' }],
    };
    const occurrence: NonNullable<typeof scheduledRecord> = {
      id: 'occurrence', definitionId: 'schedule', taskId: source.id, status: 'completed',
      finishedAt: 5, error: null, plan: { assessmentItems: undefined },
    };
    try {
      scheduledRecord = occurrence;
      const completed = renderDetail(source);
      assert.match(completed, /aria-label="本次定时执行的对话"/);
      assert.match(completed, /对本次产物的修改意见/);
      assert.match(completed, /aria-label="最初的用户任务"/);
      assert.doesNotMatch(completed, /继续对话|aria-label="编排会话"/);

      const unregistered = { ...source, deliverables: [{ id: 'loose-file', name: '草稿.md', path: 'reports/草稿.md', note: '', category: 'unverified' as const }] };
      assert.match(renderDetail(unregistered), /本次定时执行的对话/);

      scheduledRecord = { ...occurrence, status: 'running', finishedAt: null };
      assert.doesNotMatch(renderDetail(source), /本次定时执行的对话/);

      scheduledRecord = { ...occurrence, id: 'other-occurrence' };
      assert.doesNotMatch(renderDetail(source), /本次定时执行的对话/);
    } finally { scheduledRecord = undefined; }
  });

  it('keeps operation details in scheduled history and displays the actual run status in the work header', () => {
    const scheduledWork: WorkItem = { ...work, kind: 'flow', workType: { state: 'resolved', kind: 'arrangement' },
      scheduledOrigin: { definitionId: 'schedule', occurrenceId: 'occurrence' } };
    const record = { id: 'occurrence', definitionId: 'schedule', taskId: work.id, finishedAt: null, error: null, plan: { assessmentItems: undefined } };
    try {
      scheduledRecord = { ...record, status: 'running', operations: [
        { key: '0'.repeat(64), tool: 'dingtalk_execute', status: 'succeeded' },
      ] };
      const activeHtml = renderDetail({ ...scheduledWork, status: 'running', isActive: true });
      assert.match(activeHtml, /data-work-status="running"/);
      assert.doesNotMatch(activeHtml, /操作执行记录|钉钉操作|定时执行异常|aria-label="(?:工作对话|编排会话)"/);
      const settlingHtml = renderDetail(scheduledWork);
      assert.match(settlingHtml, /正在结束任务/);
      assert.doesNotMatch(settlingHtml, /data-work-status="completed"|aria-label="(?:工作对话|编排会话)"/);
      scheduledRecord = { ...record, status: 'failed', finishedAt: 5,
        error: { code: 'SCHEDULED_OUTPUT_NOT_DELIVERED', action: 'blocked', message: '未能交付报表' },
        operations: [{ key: '0'.repeat(64), tool: 'scheduled_file_publish', target: 'report.txt', status: 'not-executed', reason: 'file-not-published' }] };
      const html = renderDetail(scheduledWork);
      assert.match(html, /data-work-status="failed"/);
      assert.match(html, /aria-label="定时执行异常".*未能交付报表.*aria-label="查看执行记录"/);
      assert.doesNotMatch(html, /成果核对/);
      assert.match(html, /aria-label="编排执行过程"/);
      assert.doesNotMatch(html, /aria-label="(?:工作对话|编排会话)"/);
      assert.doesNotMatch(html, /操作执行记录|重试此节点|定时计划已完成|全部工作已完成/);
      const routes: unknown[] = [];
      const mounted = mountDetail(scheduledWork, { navigate: route => { routes.push(route); } });
      const history = mounted.find(element => element.type === 'button' && element.props['aria-label'] === '查看执行记录');
      (history.props.onClick as () => void)();
      assert.deepEqual(routes, [{ name: 'scheduled', taskId: 'schedule', runId: 'occurrence', view: 'history' }]);
      scheduledRecord = { ...record, status: 'failed', error: { code: 'EXECUTION_UNCERTAIN', action: 'fail', outcomeUncertain: true, message: '发送结果尚未确认' } };
      const uncertain = renderDetail({ ...scheduledWork, status: 'paused' });
      assert.match(uncertain, /data-work-status="failed"/);
      assert.match(uncertain, />执行失败</);
      assert.match(uncertain, /aria-label="定时执行异常".*发送结果尚未确认.*aria-label="查看执行记录"/);
      assert.doesNotMatch(uncertain, /重试此节点|>需要核查</);
      scheduledRecord = { ...record, status: 'completed', finishedAt: 5 };
      const completedHtml = renderDetail(scheduledWork);
      assert.match(completedHtml, />已完成</);
      assert.match(completedHtml, /aria-label="编排执行过程"/);
      assert.doesNotMatch(completedHtml, /aria-label="(?:工作对话|编排会话)"/);
      scheduledRecord = { ...record, id: 'another-occurrence', status: 'completed', finishedAt: 5 };
      assert.doesNotMatch(renderDetail(scheduledWork), /aria-label="编排会话"/);
      scheduledRecord = { ...record, status: 'completed', finishedAt: 5 };
      scheduledRecord = { ...scheduledRecord, error: { code: 'SCHEDULED_OUTCOMES_VERIFIED_WITH_WARNINGS', action: 'warn', message: '必要成果已核验，辅助操作未执行。' } };
      const warning = renderDetail(scheduledWork);
      assert.match(warning, /data-work-status="completed"/);
      assert.match(warning, /class="ent-flow-act ent-failure-notice" aria-label="定时执行警告"/);
      assert.doesNotMatch(warning, /定时执行异常/);
    } finally { scheduledRecord = undefined; }
  });

  it('warns only for explicit send problems without downgrading a completed run', () => {
    const scheduledWork: WorkItem = { ...work, kind: 'flow', workType: { state: 'resolved', kind: 'arrangement' },
      scheduledOrigin: { definitionId: 'schedule', occurrenceId: 'occurrence' } };
    const record = { id: 'occurrence', definitionId: 'schedule', taskId: work.id, finishedAt: 7, status: 'completed' as const, error: null, plan: {} };
    const failed = { key: 'a', tool: 'wechat_send', wechatItem: 'first', status: 'failed' as const, reason: 'platform-rejected' as const };
    const accepted = { key: 'b', tool: 'wechat_send', wechatItem: 'first', status: 'succeeded' as const };
    try {
      scheduledRecord = { ...record, operations: [failed, accepted,
        { key: 'c', tool: 'qqmail_execute', status: 'unknown', reason: 'submission-uncertain' },
        { key: 'd', tool: 'mail_assistant_execute', status: 'failed', reason: 'receipt-unverified' },
        { key: 'e', tool: 'dingtalk_execute', dingTalkAction: 'aitable record list', status: 'failed', reason: 'platform-rejected' },
      ], error: { code: 'SCHEDULED_WECHAT_SUBMITTED', action: 'warn', message: '尚未确认送达' } };
      assert.doesNotMatch(renderDetail(scheduledWork), /定时执行警告|定时执行异常|尚未确认送达|发送失败/);
      scheduledRecord = { ...record, operations: [failed, accepted, { ...failed, key: 'f', wechatItem: 'second' },
        { key: 'g', tool: 'qqmail_execute', status: 'failed', reason: 'platform-rejected' },
        { key: 'h', tool: 'dingtalk_execute', dingTalkAction: 'chat +dm', status: 'failed', reason: 'authentication-required' }] };
      const html = renderDetail(scheduledWork);
      assert.match(html, /data-work-status="completed"/);
      assert.match(html, /定时执行警告.*任务已完成，但微信消息发送失败、QQ 邮件发送失败、钉钉消息发送失败。.*查看执行记录/);
      assert.doesNotMatch(html, /定时执行异常|重试此节点/);
      scheduledRecord = { ...record, operations: [{ key: 'i', tool: 'wechat_send', status: 'not-executed', reason: 'wechat-rebind' }] };
      assert.match(renderDetail(scheduledWork), /微信消息未发送/);
    } finally { scheduledRecord = undefined; }
  });

  it('shows no pending confirmation or spinner after a scheduled run closes and lists its saved images', () => {
    const step: WorkItem['steps'][number] = { id: 'draft', title: '生成内容', employeeId: 'employee-a', employeeName: '员工',
      input: '', output: '', dependsOn: [], needsConfirm: false, state: 'waiting-user' };
    const scheduledWork: WorkItem = { ...work, kind: 'flow', status: 'waiting-user', workType: { state: 'resolved', kind: 'arrangement' },
      scheduledOrigin: { definitionId: 'schedule', occurrenceId: 'occurrence' }, steps: [step, { ...step, id: 'done', state: 'done' },
        { ...step, id: 'cover', state: 'running' }, { ...step, id: 'failed', state: 'failed' }],
      deliverables: ['draft.md', 'notes.md'].map(name => ({ id: name, name, path: `/work/${name}`, note: '', category: 'unverified' })),
      arrangementExecution: { activeRunId: null, status: 'waiting-user', updatedAt: 5,
        nodes: [{ nodeId: 'cover', status: 'interrupted', finalFiles: [], pendingConfirmation: false,
          inputRequest: { requestId: 'cover-reference', kind: 'media-spec', question: '请提供封面参考图', requirements: [] } }],
        media: ['asset-a', 'asset-b', 'asset-c'].map(artifactId => ({ nodeId: 'draft', nodeRunId: 'node-run', kind: 'image', operation: 'generate',
          phase: 'blocked', jobId: `job-${artifactId}`, inputs: [], pendingActions: ['export'], outputs: [{ artifactId, status: 'saved', mime: 'image/png' }] })) },
    };
    const cancelled: NonNullable<typeof scheduledRecord> = { id: 'occurrence', definitionId: 'schedule', taskId: work.id,
      status: 'cancelled', finishedAt: 6, error: null, plan: { assessmentItems: [] } };
    try {
      const waiting = /等待你(?:的)?确认|ent-transcript-waiting/;
      assert.equal(waiting.exec(renderDetail({ ...scheduledWork, status: 'paused' }))?.[0], undefined);
      scheduledRecord = { ...cancelled, status: 'running', finishedAt: null };
      assert.match(renderDetail({ ...scheduledWork, isActive: true }), /等待你(?:的)?确认/);
      scheduledRecord = cancelled;
      const html = renderDetail(scheduledWork);
      assert.match(html, /已取消/);
      assert.match(html, /ent-transcript-node interrupted.*data-node-id="draft"/);
      assert.match(html, /ent-transcript-node done.*data-node-id="done"/);
      assert.match(html, /ent-transcript-node failed.*data-node-id="failed"/);
      assert.doesNotMatch(html, /等待你(?:的)?确认|ent-transcript-waiting|提交补充并继续/);
      const mounted = mountDetail(scheduledWork);
      (mounted.find(element => element.props['aria-label'] === '查看产出结果').props.onClick as () => void)();
      mounted.render();
      assert.deepEqual(mounted.find(element => element.props.className === 'ent-wk-result-count').props.children, [5, ' 个文件']);
      assert.ok(mounted.find(element => element.type === 'h3' && element.props.children === '已保存 · 未验收'));
      for (const assetId of ['asset-a', 'asset-b', 'asset-c']) {
        const card = mounted.find(element => (element.props.mediaRequest as { assetId?: string } | undefined)?.assetId === assetId);
        assert.equal(card.type, ResultFileCard);
        assert.deepEqual(card.props.mediaRequest, { taskId: work.id, assetId });
      }
    } finally { scheduledRecord = undefined; }
  });

  it('does not re-assess a completed schedule even with legacy assessment items', () => {
    const scheduledWork: WorkItem = { ...work, kind: 'flow', workType: { state: 'resolved', kind: 'arrangement' },
      scheduledOrigin: { definitionId: 'schedule', occurrenceId: 'occurrence' }, arrangementExecution: {
        activeRunId: null, status: 'completed', updatedAt: 5, nodes: [{ nodeId: 'employee-work', status: 'completed',
          finalFiles: [{ id: 'report', path: 'report.md', format: 'md', size: 10, sha256: 'a'.repeat(64), nodeRunId: 'node-run', validatedAt: 5 }] }],
      } };
    scheduledRecord = { id: 'occurrence', definitionId: 'schedule', taskId: work.id, status: 'completed', finishedAt: 5, error: null,
      plan: { assessmentItems: [
        { kind: 'file', title: '生成报告', source: '生成报告', deliverableId: 'report' },
        { kind: 'external', title: '发送报告', source: '发送报告', includesFile: true },
      ] } };
    try {
      const html = renderDetail(scheduledWork);
      assert.match(html, /data-work-status="completed"/);
      assert.doesNotMatch(html, /成果核对|待核验|定时执行异常|内容要求未独立复核/);
    } finally { scheduledRecord = undefined; }
  });

  it('keeps the failure reason visible while the scheduled record is loading', () => {
    const html = renderDetail({ ...work, kind: 'flow', workType: { state: 'resolved', kind: 'arrangement' },
      scheduledOrigin: { definitionId: 'schedule', occurrenceId: 'occurrence' }, status: 'failed', stopReason: '交付物路径不符' });
    assert.match(html, /data-work-status="failed"/);
    assert.match(html, /aria-label="定时执行异常".*交付物路径不符/);
  });

  it('preserves a historical failure without recomputing the outcome', () => {
    const scheduledWork: WorkItem = { ...work, kind: 'flow', workType: { state: 'resolved', kind: 'arrangement' },
      scheduledOrigin: { definitionId: 'schedule', occurrenceId: 'occurrence' }, arrangementExecution: {
        activeRunId: null, status: 'completed', updatedAt: 5, nodes: [{ nodeId: 'employee-work', status: 'completed',
          finalFiles: [{ id: 'report', path: 'report.md', format: 'md', size: 10, sha256: 'a'.repeat(64), nodeRunId: 'node-run', validatedAt: 5 }] }],
      } };
    scheduledRecord = { id: 'occurrence', definitionId: 'schedule', taskId: work.id, status: 'failed', finishedAt: 5,
      error: { code: 'SCHEDULED_OPERATION_NOT_EXECUTED', action: 'fail', message: '操作未执行' }, plan: {} };
    try {
      const html = renderDetail(scheduledWork);
      assert.match(html, /data-work-status="failed"/);
      assert.match(html, /aria-label="定时执行异常".*操作未执行/);
      assert.doesNotMatch(html, /成果核对|任务内容要求 · 待核验|平台已确认发送/);
    } finally { scheduledRecord = undefined; }
  });

  it('keeps deletion behind work information and an explicit confirmation', () => {
    const html = renderDetail(work);
    const info = html.indexOf('aria-label="工作信息"');
    assert.ok(info > 0);
    assert.ok(html.indexOf('删除记录', info) > info);
    assert.doesNotMatch(html, />确认删除</);
  });

  it('does not introduce conversation media operations into flow work', () => {
    assert.doesNotMatch(renderDetail({ ...work, kind: 'flow', workType: { state: 'resolved', kind: 'arrangement' } }), /aria-label="图片创作与成果"/);
  });

  it('keeps arrangement media previews unmounted until the results inspector opens', () => {
    const flow = { ...work, kind: 'flow' as const, workType: { state: 'resolved' as const, kind: 'arrangement' as const },
      arrangementExecution: { activeRunId: null, status: 'completed' as const, nodes: [], updatedAt: 1, media: [{ nodeId: 'image', nodeRunId: 'run-1', kind: 'image' as const, operation: 'generate' as const,
        inputs: [], pendingActions: [],
        phase: 'ready' as const, jobId: 'job-1', outputs: [{ artifactId: 'asset-1', status: 'saved' as const }] }] } };
    assert.match(renderDetail(flow), /查看产出结果/);
    assert.doesNotMatch(renderDetail(flow), /编排媒体成果/);
  });

  it('shows the real media waiting stage instead of a fabricated percentage', () => {
    const flow: WorkItem = { ...work, kind: 'flow', status: 'running', progress: 50,
      workType: { state: 'resolved', kind: 'arrangement' },
      steps: [{ id: 'image', title: '生成媒体', employeeId: 'employee-a', employeeName: '员工', input: '', output: '', dependsOn: [], needsConfirm: false, state: 'running' }],
      arrangementExecution: { activeRunId: 'run-1', status: 'running', updatedAt: 1,
        nodes: [{ nodeId: 'image', status: 'running', finalFiles: [] }],
        media: [{ nodeId: 'image', nodeRunId: 'run-1', kind: 'video', operation: 'text-to-video', inputs: [], pendingActions: [],
          phase: 'tracking', jobId: 'job-1', outputs: [{ artifactId: 'video-1', status: 'pending' }] }] } };
    const html = renderDetail(flow);
    assert.match(html, /供应商正在生成媒体/);
    assert.doesNotMatch(html, />50%<\/b>/);
    assert.match(html, /media-waiting/);
    assert.match(html, /aria-label="编排执行过程"/);
    assert.doesNotMatch(html, /查看工作过程|aria-label="工作对话"/);
  });

  it('keeps the failed-node retry visible alongside running peers and saved media', () => {
    const flow: WorkItem = { ...work, kind: 'flow', status: 'running',
      workType: { state: 'resolved', kind: 'arrangement' },
      steps: ['failed', 'peer'].map(id => ({ id, title: id, employeeId: 'employee-a', employeeName: '员工',
        input: '', output: '', dependsOn: [], needsConfirm: false, state: id === 'failed' ? 'failed' : 'running' })),
      arrangementExecution: { activeRunId: 'parent', status: 'running', updatedAt: 1,
        nodes: [{ nodeId: 'failed', status: 'failed', finalFiles: [] }, { nodeId: 'peer', status: 'running', finalFiles: [] }],
        media: [{ nodeId: 'peer', nodeRunId: 'run-1', kind: 'image', operation: 'generate', inputs: [], pendingActions: [],
          phase: 'ready', jobId: 'job-1', outputs: [{ artifactId: 'asset-1', status: 'saved' }] }] } };
    const html = renderDetail(flow);
    assert.equal((html.match(/aria-label="重试此节点：failed"/g) ?? []).length, 1);
    assert.doesNotMatch(html, /查看工作过程|aria-label="工作过程"|aria-label="工作对话"|补充说明/);
    assert.ok(html.indexOf('ent-failed-node-actions') < html.indexOf('aria-label="编排执行过程"'));
    assert.doesNotMatch(html, /重试此节点：peer/);
    assert.doesNotMatch(html, /编排媒体成果/);
    assert.match(html, /正在处理/);
  });

  it('offers previews for supported conversation documents without node delivery identities', () => {
    const html = renderDetail({ ...work, deliverables: ['doc', 'docx', 'xlsx', 'pptx', 'pdf', 'md', 'txt', 'zip'].map((format, index) => ({
      id: `${work.id}-file-${index}`, name: `report.${format}`, path: `C:\\work\\report.${format}`, note: '对话成果', format,
    })) })
    for (const format of ['doc', 'docx', 'xlsx', 'pptx', 'pdf', 'md', 'txt']) assert.match(html, new RegExp(`aria-label="预览文档：report\\.${format}"`))
    assert.match(html, /aria-label="另存为：report\.doc"/)
    assert.match(html, /aria-label="另存为：report\.docx"/)
    assert.doesNotMatch(html, /aria-label="另存为：report\.pdf"/)
    assert.doesNotMatch(html, /aria-label="预览文档：report\.zip"/)
    assert.match(html, /打开所在文件夹/)
    assert.doesNotMatch(html, /复制路径/)
  });

  it('keeps file results to the name and actions without notes or premature empty copy', () => {
    const html = renderDetail({ ...work, deliverables: [{ id: 'report', name: 'report.docx', path: 'C:\\work\\report.docx', note: '内部节点交付说明', format: 'docx' }] });
    assert.match(html, /report\.docx/);
    assert.doesNotMatch(html, /内部节点交付说明|暂无产出结果|员工还没有产出文件/);
  });

  it('renders registered Kdocs PDFs as online results only and ignores unsafe URLs', () => {
    const item = buildWorkItem({ task: {
      id: 'cloud-work', title: '生成 PDF', prompt: '生成 PDF', status: 'completed', workDir: null,
      createdAt: 1, startedAt: 2, completedAt: 3, error: null, files: [], logs: [],
      ownerId: 'member', ownerEnterpriseId: 'enterprise', activeRunId: null,
      workType: { state: 'resolved', kind: 'conversation' }, cloudDocuments: [
      { provider: 'kdocs', fileId: '1', name: '测试文档.pdf', url: 'https://www.kdocs.cn/l/Pdf1' },
      { provider: 'kdocs', fileId: '2', name: '不可信.pdf', url: 'https://www.kdocs.cn.example/l/Pdf2' },
    ] }, employees: [] });
    const html = renderDetail(item);
    assert.match(html, /href="https:\/\/www\.kdocs\.cn\/l\/Pdf1" target="_blank" rel="noopener noreferrer" aria-label="打开在线文档：测试文档\.pdf"/);
    assert.match(html, /金山文档 · 在线/);
    assert.doesNotMatch(html, /暂无产出结果|预览文档：测试文档|另存为：测试文档|不可信\.pdf/);
  });

  it('shows one short empty state for an arrangement with no file or media results', () => {
    const flow = { ...work, kind: 'flow' as const, workType: { state: 'resolved' as const, kind: 'arrangement' as const },
      arrangementExecution: { activeRunId: null, status: 'completed' as const, nodes: [], updatedAt: 1, media: [] } };
    const html = renderDetail(flow);
    assert.match(html, /暂无产出结果/);
    assert.doesNotMatch(html, /员工还没有产出文件|尚无视频任务/);
  });

  it('lists saved files under a separate unverified group even when the work failed', () => {
    const flow: WorkItem = { ...work, kind: 'flow', status: 'failed', workType: { state: 'resolved', kind: 'arrangement' },
      arrangementExecution: { activeRunId: null, status: 'failed', nodes: [], updatedAt: 1 },
      deliverables: [{ id: 'output-draft', name: '朋友圈文案.md', path: 'C:\\work\\朋友圈文案.md', note: '', format: 'md', category: 'unverified' }] };
    const html = renderDetail(flow);
    assert.match(html, /已产出 · 未验收/);
    assert.match(html, /预览文档：朋友圈文案\.md/);
    assert.doesNotMatch(html, /暂无产出结果|最终产物/);
  });

  it('offers accepted node documents while parallel arrangement nodes are still running', () => {
    const flow = { ...work, kind: 'flow' as const, status: 'running' as const,
      workType: { state: 'resolved' as const, kind: 'arrangement' as const },
      deliverables: [{ id: 'node-a:report', name: 'report.docx', path: 'C:\\work\\report.docx', note: '节点最终交付物 · A',
        category: 'final' as const, nodeId: 'node-a', nodeTitle: 'A', deliverableId: 'report', format: 'docx' }],
      arrangementExecution: { activeRunId: 'run', status: 'running' as const, updatedAt: 1,
        nodes: [{ nodeId: 'node-a', status: 'completed' as const, finalFiles: [{ id: 'report', path: 'report.docx', format: 'docx', size: 5,
          sha256: 'a'.repeat(64), nodeRunId: 'node-run-a', validatedAt: 1, snapshot: { sha256: 'a'.repeat(64), size: 5, source: 'confirmed' as const } }] },
        { nodeId: 'node-b', status: 'running' as const, finalFiles: [] }] } };
    const html = renderDetail(flow);
    assert.match(html, /最终产物/);
    assert.match(html, /aria-label="预览文档：report\.docx"/);
    assert.match(html, /打开所在文件夹/);
  });
});
