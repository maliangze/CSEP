/* global window, document, innerWidth, getComputedStyle */
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { chromium } from 'playwright-core'

const root = fileURLToPath(new URL('../', import.meta.url))
const creationNavigationOnly = process.argv.includes('--creation-navigation')
const executionSelectionOnly = process.argv.includes('--execution-selection')
const wechatPreviewOnly = process.argv.includes('--wechat-preview')
const creationDeletionOnly = process.argv.includes('--creation-deletion')
const historyLabelsOnly = process.argv.includes('--history-labels')
const groupingOnly = process.argv.includes('--task-grouping')
const defaultWorkspaceOnly = process.argv.includes('--default-workspace')
const outputDirectoryOnly = process.argv.includes('--output-directory')
const dataRangeOnly = process.argv.includes('--data-range')
const permissionTiersOnly = process.argv.includes('--permission-tiers')
const resultFollowupOnly = process.argv.includes('--result-followup')
const executionFocusStyle = control => control.evaluate(element => {
  const outer = getComputedStyle(element.closest('.ent-rs-compact, .ent-rs-model, .ent-chat-who'))
  const inner = getComputedStyle(element)
  return { outer: outer.outlineStyle, outerShadow: outer.boxShadow, inner: inner.outlineStyle,
    width: inner.outlineWidth, offset: inner.outlineOffset, shadow: inner.boxShadow, decoration: inner.textDecorationLine,
    outerBackground: outer.backgroundColor, outerBorder: outer.borderColor, innerBorder: inner.borderWidth }
})
const checkModeChrome = ({ outer, outerShadow, inner, shadow, decoration, outerBorder, innerBorder }) => {
  assert.deepEqual({ outer, outerShadow, inner, shadow, decoration, outerBorder, innerBorder }, {
    outer: 'none', outerShadow: 'none', inner: 'none', shadow: 'none', decoration: 'none',
    outerBorder: 'rgba(0, 0, 0, 0)', innerBorder: '0px',
  })
}
const checkPointerMode = async (page, control) => {
  await control.hover()
  checkModeChrome(await executionFocusStyle(control))
  await control.click()
  assert.equal(await control.evaluate(element => element === document.activeElement), true)
  checkModeChrome(await executionFocusStyle(control))
  await page.keyboard.press('Escape')
}
const checkKeyboardExecutionFocus = async (page, control) => {
  await control.focus()
  await page.keyboard.press('Tab')
  const restingBackground = (await executionFocusStyle(control)).outerBackground
  await page.keyboard.press('Shift+Tab')
  assert.equal(await control.evaluate(element => element.matches(':focus-visible')), true)
  const style = await executionFocusStyle(control)
  if (await control.evaluate(element => element instanceof HTMLSelectElement)) {
    checkModeChrome(style)
    assert.notEqual(style.outerBackground, restingBackground)
  } else {
    const { outer, outerShadow, inner, width, offset, shadow } = style
    assert.deepEqual({ outer, outerShadow, inner, width, offset, shadow }, {
      outer: 'none', outerShadow: 'none', inner: 'solid', width: '1px', offset: '-2px', shadow: 'none',
    })
  }
}
const fixture = `
import React from 'react';
import { createRoot } from 'react-dom/client';
import { ScheduledTasksPage } from './src/pages/enterprise/ScheduledTasksPage';
import { WorkDetailPage } from './src/pages/enterprise/WorkDetailPage';
import { WorkHubPage } from './src/pages/enterprise/WorkHubPage';
import { WorkScheduleDialog } from './src/components/enterprise/scheduled/WorkScheduleDialog';
import { AppSideNav } from './src/components/enterprise/AppSideNav';
import { FeedbackProvider } from './src/components/feedback/FeedbackProvider';
import { cronPreview } from './src/shared/cron-schedule';
import './src/styles/enterprise.css';
import './src/styles/arrange.css';
import './src/styles/scheduled-tasks.css';
const data = { definitions: [], occurrences: [], creations: [], schedulerState: 'running' };
const counters = { create: 0, edit: 0, plan: 0, check: 0, interpret: 0, runNow: 0, deleteTask: 0, deleteCreation: 0 };
window.testData = data; window.counters = counters;
window.creationCalls = []; window.lostResponse = false; window.workScheduleCalls = []; window.loseWorkResponse = false;
const copy = value => structuredClone(value);
const followupMode = new URLSearchParams(window.location.search).has('result-followup');
const followupCalls = { attachments: [], start: [], continue: [] };
window.followupCalls = followupCalls;
const employee = { id: 'employee', name: '行业研究员', roleName: '行业研究', intro: '', avatar: null, avatarAsset: null, assignedToMe: true, availability: 'ready', allowedModels: ['test-model'] };
const employees = [employee, { ...employee, id: 'employee-alt', name: '数据分析师', allowedModels: ['alternate-model'] }, { ...employee, id: 'employee-blocked', assignedToMe: false, allowedModels: ['restricted-model'] }];
const find = id => data.definitions.find(item => item.id === id);
const change = (value, mutate) => {
 const item = find(value.id);
 if (item.revision !== value.expectedRevision) return { success: false, error: { message: '配置已经变化，请刷新' } };
 mutate(item); item.revision++; return { success: true, data: copy(item) };
};
window.electronAPI = {
 async getScheduledWorkSource(taskId) { return {success: true, data: {taskId, title: '原工作标题', planHash: 'a'.repeat(64), subscriptionId: 'employee', modelId: 'test-model'}}; },
 async createScheduledTaskFromWork(request) {
  window.workScheduleCalls.push(copy(request));
  let item = find(request.requestId);
  if (!item) {
   const input = {name: request.name, goal: '复制原工作完整计划', mode: 'auto', subscriptionId: 'employee', modelId: 'test-model', workDir: 'D:/reports', timezone: request.timezone, permissions: {preset: 'workspace-edit', approvalMode: 'confirm-each'}, scheduledAt: request.scheduledAt, recurrence: request.recurrence};
   item = {id: request.requestId, revision: 1, enabled: true, deleted: false, nextRunAt: input.scheduledAt, planInputKey: 'key', createdAt: Date.now(), updatedAt: Date.now(), input,
    plan: {status: 'ready', kind: 'arrangement', title: '原工作标题', intentAnalysis: null, source: {taskId: request.taskId, templateId: 'template', planHash: 'b'.repeat(64), requestKey: 'c'.repeat(64)}, nodes: [{id: 'writer', subscriptionId: 'employee', modelId: 'test-model', title: '报告', instruction: '写报告', expectedOutput: '报告文件', deliverables: [{id:'report',name:'报告',format:'md',path:'report.md',contentOutline:['总结'],acceptanceCriteria:['可使用']}], dependsOn:[],skillIds:[],requiresUserConfirmation:false}]}};
   data.definitions.push(item);
  }
  if (window.loseWorkResponse) { window.loseWorkResponse = false; throw Error('response lost'); }
  return {success: true, data: copy(item)};
 },
 async editScheduledTaskFromWork(value) { return change(value, item => { item.input = {...item.input, name: value.name, scheduledAt: value.scheduledAt, timezone: value.timezone, recurrence: value.recurrence}; item.enabled = true; item.nextRunAt = value.scheduledAt; }); },
 async submitScheduledCreation(request) {
  window.creationCalls.push(copy(request));
  if (request.message.includes('未送达')) throw Error('unreachable');
  let item = data.creations.find(value => value.id === request.requestId);
  if (item && item.request.message === request.message && item.stage !== 'failed') { window.lostResponse = false; return {success: true, data: copy(item)}; }
  const {requestId, expectedRevision, resumeFromProgress, ...input} = request;
  if (!item) {
   item = {id: requestId, revision: 1, stage: 'parsing', request: input, submissionKey: 'key', parsedSubmissionKey: null, definitionSubmissionKey: null, referenceNow: Date.now(), messages: [{role: 'user', content: input.message}], interpretation: null, definitionId: null, definitionInput: null, error: null, createdAt: Date.now(), updatedAt: Date.now()};
   data.creations.push(item);
  } else { if (expectedRevision !== item.revision) return {success: false, error: {message: '创建状态已变化'}}; item.request = input; item.messages.push({role: 'user', content: input.message}); item.revision++; }
  const needsInput = input.message.includes('问题');
  item.interpretation = {status: needsInput ? 'needs_input' : 'ready', task: {title: '自然语言报告', goal: input.message, deliverables: ['report.docx'], execution: {mode: 'employee', subscriptionId: 'employee'}, schedule: {kind: 'cron', timezone: input.timezone, expression: '0 9 * * *', localDateTime: null, description: '每天早上九点'}}, questions: needsInput ? [{field: 'schedule', question: '请问每天几点执行？'}] : [], reasons: []};
  item.stage = needsInput ? 'needs_input' : input.message.includes('保持规划') ? 'planning' : 'completed'; item.revision++;
  if (item.stage === 'completed') {
   const definition = {id: requestId, revision: 3, enabled: true, deleted: false, nextRunAt: Date.now()+86400000, planInputKey: 'key', createdAt: Date.now(), updatedAt: Date.now(), input: {name: '自然语言报告', goal: input.message, mode: 'employee', subscriptionId: 'employee', modelId: input.modelId, workDir: input.workDir, timezone: input.timezone, permissions: input.permissions, scheduledAt: cronPreview('0 9 * * *', input.timezone, Date.now(), 1)[0], recurrence: {frequency: 'cron', interval: 1, preset: 'daily', expression: '0 9 * * *', description: '每天早上九点'}}, plan: {status: 'ready', objective: '报告', instruction: '生成报告文件', expectedOutput: 'report.docx', deliverables: [{id: 'file', name: '报告', path: 'report.docx', format: 'docx', contentOutline: ['总结'], acceptanceCriteria: ['来源清晰']}]}};
   data.definitions.push(definition); item.definitionId = definition.id; item.definitionInput = copy(definition.input);
  }
  if (input.message.includes('丢失响应')) { window.lostResponse = true; throw Error('response lost'); }
  if (input.message.includes('保持规划')) { const reply = copy(item); return new Promise(resolve => { window.finishCreation = () => resolve({success: true, data: reply}); }); }
  return {success: true, data: copy(item)};
 },
 async cancelScheduledCreation(value) {
  const item = data.creations.find(item => item.id === value.id);
  if (value.expectedRevision !== item.revision) return {success: false, error: {message: '创建状态已变化'}};
  item.stage = 'cancelled'; item.revision++; return {success: true, data: copy(item)};
 },
 async deleteScheduledCreation(value) {
  counters.deleteCreation++;
  const item = data.creations.find(item => item.id === value.id);
  if (value.expectedRevision !== item.revision) return {success: false, error: {message: '创建状态已变化'}};
  item.deleted = true; item.revision++; return {success: true, data: copy(item)};
 },
 async interpretScheduleTime(value) { counters.interpret++; if (value.description.includes('网络失败')) throw Error('offline'); if (value.description.includes('不明确')) return {success: true, data: {status: 'blocked', reasons: ['请明确运行时间']}}; return {success: true, data: {status: 'ready', expression: '30 9 1,15,30 * *'}}; },
 async listScheduledTasks() { return { success: true, data: copy({...data, creations: window.lostResponse ? [] : data.creations}) }; },
  async beginAttachmentImport() { return { success: true, data: { sessionId: 'followup-files', attachments: [] } }; },
  async cancelAttachmentImport() { return { success: true }; },
  async runResultFileAction(request) {
   followupCalls.attachments.push(copy(request));
   if (window.failFollowupAttachment) {
    window.failFollowupAttachment = false;
    return { success: false, error: { message: '测试：附件暂不可用' } };
   }
   return { success: true, data: { sessionId: request.sessionId, attachments: [{ attachmentId: 'report-copy', sha256: 'a'.repeat(64),
    displayName: '经营日报.xlsx', mediaType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', byteLength: 1024, extractionStatus: 'ready', warnings: [] }] } };
  },
  async conversationQueue() { return { success: true, queue: { paused: false, items: [], failed: null } }; },
  async getTaskMedia() { return { success: true, data: { capabilities: null, unavailableReason: null, assets: [], selectedReferenceIds: [], jobs: [], archived: false } }; },
  async getTaskVideo() { return { success: true, data: { mock: true, runtime: { protocolVersion: 1, executionAvailable: false, defaultProfileId: null, tools: [], profiles: [] }, jobs: [] } }; },
  async getArrangementDiscussion() { return { success: true, discussion: { messages: [], running: false } }; },
 async retryFailedScheduledRun(id) {
  const source = data.occurrences.find(run => run.id === id);
  const run = {...copy(source), id: 'retry-' + id, taskId: 'retry-work', manualRetry: {sourceRunId: id, definitionRevision: find(source.definitionId).revision},
   status: 'pending', firstEligibleAt: Date.now(), attempts: [], error: null, startedAt: null, finishedAt: null};
  data.occurrences.push(run);
  return { success: true, data: { runId: run.id } };
 },
 async createScheduledTask({requestId, input}) {
  counters.create++;
  const old = find(requestId);
  if (old) return { success: true, data: copy(old) };
  const item = { id: requestId, input, revision: 1, enabled: false, deleted: false, nextRunAt: null, plan: null, planInputKey: null, createdAt: Date.now(), updatedAt: Date.now() };
  data.definitions.push(item); return { success: true, data: copy(item) };
 },
 async editScheduledTask(value) { counters.edit++; return change(value, item => { item.input = value.input; item.enabled = false; item.nextRunAt = null; item.pausedAt = null; }); },
 async planScheduledTask(value) { counters.plan++; return change(value, item => { item.planInputKey = 'key'; item.plan = { status: 'ready', objective: '生成行业报告', instruction: '读取当前员工技能，研究并生成可用文件。', expectedOutput: '行业报告.docx', deliverables: [{id: 'report', name: '行业报告', path: 'report.docx', format: 'docx', contentOutline: ['趋势', '建议'], acceptanceCriteria: ['来源清晰', '文件可用']}] }; }); },
 async confirmScheduledTask(value) {
  if (window.rejectEnable) { window.rejectEnable = false; return { success: false, error: { message: '测试：启用暂不可用' } }; }
  return change(value, item => { item.enabled = true; item.nextRunAt = item.input.scheduledAt; item.pausedAt = null; });
 },
 async pauseScheduledTask(value) { return change(value, item => { item.enabled = false; item.nextRunAt = null; item.pausedAt = Date.now(); }); },
 async runScheduledTaskNow(value) {
  counters.runNow++;
  const item = find(value.id);
  if (!item || item.revision !== value.expectedRevision) return { success: false, error: { message: '任务配置已变化' } };
  return { success: true, data: { runId: 'manual-run' } };
 },
 async deleteScheduledTask(value) { counters.deleteTask++; return change(value, item => { item.deleted = true; item.enabled = false; item.nextRunAt = null; item.pausedAt = null; }); },
 async checkScheduledRun(id) { counters.check++; data.occurrences.find(run => run.id === id).status = 'pending'; return {success: true}; },
 async cancelScheduledRun(id) { data.occurrences.find(run => run.id === id).status = 'cancelled'; return {success: true}; },
 async resumeScheduledTasks() { data.schedulerState = 'running'; return {success: true}; },
 async prepareDefaultWorkspaceDirectory() { return window.electronAPI.getDefaultWorkspaceDirectory(); },
 async getDefaultWorkspaceDirectory() {
  const params = new URLSearchParams(window.location.search);
  if (params.has('defer-workspace')) return new Promise(resolve => { (window.pendingDefaultDirectories ??= []).push(resolve); });
  return { success: true, path: params.get('default-workspace') };
 },
 onPiEvent() { return () => {}; },
 async listTaskRuns() { return { success: true, runs: [] }; },
 async getTaskTimeline() { return { success: true, events: [] }; },
};
window.seedRun = status => {
 const item = data.definitions[0]; item.enabled = false; item.nextRunAt = null;
 data.occurrences = [{id: 'run-' + status, definitionId: item.id, revision: item.revision, scheduledAt: item.input.scheduledAt, input: copy(item.input), plan: copy(item.plan), taskId: 'work', status,
 firstEligibleAt: Date.now(), startDeadline: Date.now()+3600000, startedAt: Date.now(), finishedAt: null, nextRetryAt: null, stopReason: null,
 error: status === 'failed' ? {code: 'EXECUTION_UNCERTAIN', message: '执行已中断或结果无法确认，本次未自动重跑。', action: 'fail', outcomeUncertain: true} : null,
 attempts: [{id: 'attempt', number: 1, startedAt: Date.now(), finishedAt: null, status: 'admitted', error: null}]}];
};
function App() {
 const dark = new URLSearchParams(window.location.search).has('dark');
 const [scope, setScope] = React.useState('test-user'); window.switchScope = setScope;
 const [route, setRoute] = React.useState(() => !followupMode ? { name: 'scheduled' }
  : window.innerWidth <= 760 && !sessionStorage.getItem('test-followup')
   ? { name: 'scheduled', taskId: 'recurring-report', view: 'history' } : { name: 'work', workId: 'work' });
 const [conversation, setConversation] = React.useState(() => followupMode ? JSON.parse(sessionStorage.getItem('test-followup')) : null);
 window.scheduleNavigate = setRoute;
 window.scheduleRoute = route;
 React.useEffect(() => { if (conversation) sessionStorage.setItem('test-followup', JSON.stringify(conversation)); }, [conversation]);
 React.useEffect(() => { if (new URLSearchParams(window.location.search).has('work-import')) window.openWorkSchedule(); }, []);
 const history = React.useRef([]);
 const navigate = next => { history.current.push(route); setRoute(next); };
 const work = {id: 'work', title: '行业周报执行结果', goal: '研究行业并生成文件', kind: 'flow', workType: {state: 'resolved', kind: 'arrangement'}, status: 'completed', progress: 100, currentEmployeeId: employee.id, currentEmployeeName: employee.name, steps: [], nextUserAction: null, createdAt: Date.now(), updatedAt: Date.now(), participants: [employee.id], deliverables: [{id: 'report', name: '行业报告.docx', path: 'D:/reports/report.docx', note: '研究成果'}], timeline: [], messages: [{id: 'message', role: 'employee', employeeId: employee.id, employeeName: employee.name, content: '报告已完成。', createdAt: Date.now()}], activities: [], sharedContext: {goal: '', confirmedInputs: [], previousResults: [], userNotes: []}, stopReason: null, workDir: 'D:/reports', scheduledOrigin: {definitionId: data.definitions[0]?.id, occurrenceId: data.occurrences[0]?.id}};
 if (followupMode) {
  Object.assign(work.deliverables[0], { name: '经营日报.xlsx', path: 'D:/reports/report.xlsx', category: 'final', nodeId: 'employee-work', deliverableId: 'report' });
  work.steps.push({ id: 'employee-work', employeeId: employee.id, employeeName: employee.name, title: '生成经营日报', input: '', output: '', dependsOn: [], needsConfirm: false, state: 'done' });
 }
 const workspace = {
  route, employees, myEmployees: employees, works: conversation ? [work, conversation] : [work], attachmentScopeKey: scope, templates: [],
  navigate, replaceRoute: setRoute, canGoBack: true, goBack: () => setRoute(history.current.pop()), chooseFolder: async () => 'D:/客户资料/报告成果/包含较长路径的目录/项目资料',
  async startConversation(employeeId, text, options) {
   followupCalls.start.push({ employeeId, text, options: copy(options) });
   const { scheduledOrigin, ...base } = work;
   const id = 'followup-work';
   setConversation({ ...base, id, title: '继续处理经营日报', goal: text, modelId: options.modelId, kind: 'conversation', workType: { state: 'resolved', kind: 'conversation' },
    scheduledFollowup: { taskId: work.id, definitionId: scheduledOrigin.definitionId, occurrenceId: scheduledOrigin.occurrenceId },
    deliverables: [], messages: [
     { id: 'first-user', role: 'user', content: text, createdAt: Date.now() },
     { id: 'first-reply', role: 'employee', content: '已增加华东区工作表和同比列。', employeeId, employeeName: employee.name, createdAt: Date.now() },
    ] });
   if (!options.scheduledSourceTaskId) navigate({ name: 'work', workId: id });
   return true;
  },
  async sendMessage(taskId, text) {
   followupCalls.continue.push({ taskId, text });
   setConversation(current => ({ ...current, messages: [...current.messages,
    { id: 'second-user', role: 'user', content: text, createdAt: Date.now() },
    { id: 'second-reply', role: 'employee', content: '已基于新版整理汇报要点。', employeeId: employee.id, employeeName: employee.name, createdAt: Date.now() },
   ] }));
   return true;
  },
 };
 return <div className={dark ? 'ent-shell dark' : 'ent-shell'}><AppSideNav enterpriseName='示例企业' enterpriseMark='企' current={route.name} needsMeCount={0} canManage={false} userName='测试成员' collapsed={false} onToggleCollapse={() => {}} onNavigate={navigate} onOpenSettings={() => {}} onCheckUpdate={() => {}} onLogout={() => {}} /><main className='ent-shell-main'><header className='ent-topbar'>定时任务</header><div className={followupMode ? 'ent-scroll ent-scroll-work' : 'ent-scroll'}>{route.name === 'scheduled' ? <ScheduledTasksPage workspace={workspace} scopeKey={scope} /> : followupMode ? <WorkHubPage workspace={workspace} /> : <WorkDetailPage workspace={workspace} workId={route.workId ?? 'work'} />}</div></main></div>;
}
if (followupMode) {
 const scheduledAt = Date.parse('2026-11-20T01:00:00Z');
 data.definitions.push({ id: 'recurring-report', revision: 4, enabled: true, deleted: false, nextRunAt: scheduledAt, planInputKey: 'key', createdAt: Date.now(), updatedAt: Date.now(),
  input: { name: '经营日报', goal: '生成经营日报', subscriptionId: 'employee', modelId: 'test-model', workDir: 'D:/reports', timezone: 'Asia/Shanghai', scheduledAt, permissions: { preset: 'workspace-edit', approvalMode: 'confirm-each' }, recurrence: { frequency: 'daily', interval: 1 } },
  plan: { status: 'ready', objective: '生成经营日报', instruction: '制作经营日报', expectedOutput: 'report.xlsx', deliverables: [{ id: 'report', name: '经营日报', path: 'report.xlsx', format: 'xlsx', contentOutline: ['日报'], acceptanceCriteria: ['文件可用'] }] } });
 window.seedRun('completed');
 data.definitions[0].outputRequirements = [{ kind: 'xlsx-sheet', nodeId: 'employee-work', deliverableId: 'report', value: '汇总' }];
 data.definitions[0].outputRequirementsRevision = 1;
 data.occurrences[0].finishedAt = Date.now();
 const earlier = data.occurrences[0];
 data.occurrences.push({ ...copy(earlier), id: 'newer-run', taskId: 'newer-work', status: 'failed',
  scheduledAt: scheduledAt + 86400000, firstEligibleAt: scheduledAt + 86400000 });
 data.definitions[0].input.name = '更名后的经营日报';
}
createRoot(document.getElementById('root')).render(<FeedbackProvider><React.StrictMode><App /></React.StrictMode></FeedbackProvider>);
const importRoot = createRoot(document.body.appendChild(document.createElement('div')));
window.openWorkSchedule = () => importRoot.render(<React.StrictMode><WorkScheduleDialog source={{id:'source-work',title:'原工作标题'}} scopeKey='test-user' onClose={() => importRoot.render(null)} onCreated={saved => { importRoot.render(null); window.scheduleNavigate({name:'scheduled',taskId:saved.id,view:'configuration'}); }} /></React.StrictMode>);
`
const bundle = await build({ stdin: { contents: fixture, loader: 'tsx', resolveDir: root }, bundle: true, write: false, outfile: 'fixture.js', format: 'iife', jsx: 'automatic', loader: { '.png': 'dataurl', '.ico': 'dataurl', '.svg': 'dataurl' },
  define: { 'process.env.NODE_ENV': JSON.stringify('development') },
  plugins: [{ name: 'scheduled-ui-asset-stubs', setup(build) {
    // Document rendering is outside this scheduling fixture.
    build.onResolve({ filter: /\/PdfDocumentPreview$/ }, args => ({ path: args.path, namespace: 'scheduled-ui-preview' }))
    build.onLoad({ filter: /.*/, namespace: 'scheduled-ui-preview' }, () => ({ contents: 'export default function PdfDocumentPreview() { return null }', loader: 'js' }))
    build.onResolve({ filter: /\?url$/ }, args => ({ path: args.path, namespace: 'scheduled-ui-asset' }))
    build.onLoad({ filter: /.*/, namespace: 'scheduled-ui-asset' }, () => ({ contents: 'export default "scheduled-ui-test-asset"', loader: 'js' }))
  } }],
})
const js = bundle.outputFiles.find(file => file.path.endsWith('.js')).text
const css = bundle.outputFiles.find(file => file.path.endsWith('.css')).text
const server = createServer((request, response) => {
  if (request.url === '/fixture.js') { response.setHeader('Content-Type', 'text/javascript; charset=utf-8'); response.end(js) }
  else if (request.url === '/fixture.css') { response.setHeader('Content-Type', 'text/css; charset=utf-8'); response.end(css) }
  else { response.setHeader('Content-Type', 'text/html; charset=utf-8'); response.end(`<!doctype html><html><head><link rel="stylesheet" href="/fixture.css"><style>*,::before,::after{box-sizing:border-box}html,body,#root{height:100%;margin:0}body{font-family:'Segoe UI','Microsoft YaHei',sans-serif}button,input,textarea,select{font:inherit}.sr-only{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0,0,0,0)}</style></head><body><div id="root"></div><script src="/fixture.js"></script></body></html>`) }
})
await new Promise(done => server.listen(0, '127.0.0.1', done))
if (process.argv.includes('--serve')) {
  console.log(`Scheduled tasks UI preview: http://127.0.0.1:${server.address().port}`)
  await new Promise(() => {})
}
const screenshots = process.env.SCHEDULED_UI_OUTPUT_DIR || resolve(tmpdir(), 'sep-scheduled-module')
let browser
try {
  browser = await chromium.launch({ headless: true, channel: process.env.PLAYWRIGHT_CHANNEL || 'msedge' })
  if (!permissionTiersOnly && !groupingOnly && !historyLabelsOnly && !outputDirectoryOnly && !creationDeletionOnly) await mkdir(screenshots, { recursive: true })
  for (const viewport of [{ width: 1440, height: 900 }, { width: 1280, height: 620 }, { width: 1000, height: 760 }, { width: 760, height: 900 }, { width: 390, height: 844 }]) {
    const page = await browser.newPage({ viewport })
    const errors = []
    page.on('pageerror', error => errors.push(error.message))
    const flags = new URLSearchParams()
    if (viewport.width === 1280) flags.set('dark', '')
    if (resultFollowupOnly) flags.set('result-followup', '')
    const retryAttachment = resultFollowupOnly && viewport.width === 1280
    if (retryAttachment) await page.addInitScript(() => { window.failFollowupAttachment = true })
    await page.goto(`http://127.0.0.1:${server.address().port}/?${flags}`)
    if (executionSelectionOnly) {
      const composer = page.locator('.ent-sch-home-compose')
      const execution = composer.getByLabel('执行方式', { exact: true })
      const employee = composer.getByRole('button', { name: '执行员工', exact: true })
      const goal = composer.getByLabel('定时任务工作内容', { exact: true })
      const send = composer.getByRole('button', { name: '创建并启用定时任务', exact: true })
      const proceed = composer.getByRole('button', { name: '提交补充并继续创建', exact: true })
      await execution.waitFor()
      assert.deepEqual(await execution.locator('option').allTextContents(), ['指定员工', '多员工编排'])
      assert.equal(await execution.inputValue(), 'employee')
      assert.equal(await employee.getAttribute('title'), '通用助手')
      await checkPointerMode(page, execution)
      const model = composer.getByRole('combobox', { name: '模型', exact: true })
      for (const control of [execution, employee, model]) await checkKeyboardExecutionFocus(page, control)
      await composer.getByRole('button', { name: '手动设置', exact: true }).click()
      const manual = page.getByRole('dialog', { name: '新建定时任务', exact: true })
      const manualMode = manual.getByLabel('任务模式', { exact: true })
      assert.equal(await manualMode.inputValue(), 'employee')
      await checkPointerMode(page, manualMode)
      await checkKeyboardExecutionFocus(page, manualMode)
      await manualMode.selectOption('auto')
      assert.equal(await manual.getByRole('button', { name: '执行员工', exact: true }).count(), 0)
      checkModeChrome(await executionFocusStyle(manualMode))
      await manual.getByRole('button', { name: '关闭定时任务弹窗', exact: true }).click()
      await manual.waitFor({ state: 'detached' })
      const message = '问题：定期整理工作资料'
      await goal.fill(message)
      await composer.getByRole('button', { name: '选择目录', exact: true }).click()
      assert.equal(await send.isEnabled(), true)
      await employee.click()
      assert.equal(await page.getByRole('option', { name: /通用助手/ }).getAttribute('aria-selected'), 'true')
      const search = page.getByRole('textbox', { name: '搜索员工', exact: true })
      await search.fill('数据')
      await search.press('ArrowDown')
      await page.getByRole('option', { name: /数据分析师/ }).press('Enter')
      assert.equal(await employee.getAttribute('title'), '数据分析师')
      assert.equal(await employee.evaluate(element => element === document.activeElement), true)
      assert.match(await model.textContent(), /alternate-model/)
      assert.ok(await composer.evaluate(element => element.scrollWidth <= element.clientWidth + 1))
      await composer.screenshot({ path: resolve(screenshots, `execution-employee-${viewport.width}.png`) })
      await send.click()
      await page.getByRole('button', { name: '继续创建', exact: true }).click()
      assert.equal(await execution.inputValue(), 'employee')
      assert.equal(await employee.getAttribute('title'), '数据分析师')
      assert.match(await model.textContent(), /alternate-model/)
      await goal.fill('每天早上九点')
      await proceed.click()
      await page.getByText('已创建并启用', { exact: true }).first().waitFor()
      await page.getByRole('button', { name: '新建任务', exact: true }).first().click()
      await execution.selectOption('auto')
      assert.equal(await employee.count(), 0)
      await goal.fill('每天汇总资料')
      await composer.getByRole('button', { name: '选择目录', exact: true }).click()
      await composer.screenshot({ path: resolve(screenshots, `execution-auto-${viewport.width}.png`) })
      await send.click()
      await page.waitForFunction(() => window.testData.creations.filter(item => item.stage === 'completed').length === 2)
      await page.getByRole('button', { name: '新建任务', exact: true }).first().click()
      await execution.selectOption('employee')
      await employee.click()
      await page.getByRole('option', { name: /数据分析师/ }).click()
      await employee.click()
      await page.getByRole('option', { name: /通用助手/ }).click()
      assert.equal(await employee.getAttribute('title'), '通用助手')
      await goal.fill('每天汇总并发给数据分析师')
      assert.equal(await send.isEnabled(), true)
      await composer.screenshot({ path: resolve(screenshots, `execution-general-${viewport.width}.png`) })
      await send.click()
      const calls = await page.evaluate(() => window.creationCalls)
      assert.equal(calls.length, 4)
      assert.equal(calls[0].message, message)
      assert.equal(calls[0].modelId, 'alternate-model')
      assert.deepEqual(calls.map(call => call.execution), [
        { mode: 'employee', subscriptionId: 'employee-alt' }, { mode: 'employee', subscriptionId: 'employee-alt' }, { mode: 'auto' }, { mode: 'general' },
      ])
      assert.equal(calls[1].requestId, calls[0].requestId)
      assert.deepEqual(errors, [])
      await page.close()
      continue
    }
    if (resultFollowupOnly) {
      const oldFollowupButton = page.getByRole('button', { name: '继续对话', exact: true })
      const newChat = page.getByRole('region', { name: '新建工作', exact: true })
      const workList = page.getByRole('complementary', { name: '工作列表', exact: true })
      const panel = page.getByRole('region', { name: '本次定时执行的对话', exact: true })
      const editor = panel.getByRole('textbox', { name: '对本次产物的修改意见', exact: true })
      const send = panel.getByRole('button', { name: '发送', exact: true })
      const source = page.getByRole('group', { name: '定时任务来源', exact: true })
      const editSchedule = source.getByRole('button', { name: '编辑任务', exact: true })
      const editDialog = page.getByRole('dialog', { name: '编辑定时任务', exact: true })
      const execution = page.getByRole('region', { name: '本次执行详情', exact: true })
      const openDetails = execution.getByRole('button', { name: '查看工作详情与成果', exact: true })
      const timepoints = page.getByRole('group', { name: '执行时间点', exact: true })
      if (viewport.width <= 760) {
        await execution.getByRole('heading', { name: '2026/11/21 09:00:00' }).waitFor()
        await timepoints.getByRole('button', { name: /2026\/11\/20 09:00:00/ }).click()
        await openDetails.waitFor()
        assert.equal(await oldFollowupButton.count(), 0)
        await openDetails.click()
      }
      await editor.waitFor()
      await panel.getByText('成果核对', { exact: true }).waitFor()
      await panel.getByRole('region', { name: '最初的用户任务', exact: true }).waitFor()
      await panel.getByRole('button', { name: /生成经营日报/ }).waitFor()
      if (retryAttachment) await panel.getByRole('button', { name: '重试添加', exact: true }).click()
      const attachedReport = panel.getByText('经营日报.xlsx', { exact: true })
      try { await attachedReport.waitFor({ timeout: 5000 }) }
      catch (error) {
        const layout = await attachedReport.evaluate(item => {
          const boxes = []
          for (let node = item; node && !node.classList.contains('ent-scheduled-chat'); node = node.parentElement) {
            const rect = node.getBoundingClientRect()
            boxes.push([node.className, rect.width, rect.height, getComputedStyle(node).visibility])
          }
          return boxes
        }).catch(() => [])
        throw new Error(JSON.stringify({ viewport, layout, errors }), { cause: error })
      }
      assert.equal(await page.evaluate(() => window.followupCalls.start.length), 0)
      assert.equal(await oldFollowupButton.count(), 0)
      assert.equal(await newChat.count(), 0)
      assert.equal(await send.isDisabled(), true)
      assert.equal(await editor.inputValue(), '')
      const bounds = await editor.boundingBox()
      assert.ok(bounds && bounds.height > 30 && bounds.y + bounds.height <= viewport.height + 1, JSON.stringify({ viewport, bounds }))
      if ([1440, 1280, 390].includes(viewport.width)) {
        await page.screenshot({ path: resolve(screenshots, `scheduled-followup-before-${viewport.width}.png`) })
      }
      const opinion = '把华东区单独做一张表，再加一列同比'
      await editor.fill(opinion)
      await editSchedule.click()
      await editDialog.waitFor()
      const titleInput = editDialog.getByRole('textbox', { name: '任务名称', exact: true })
      assert.equal(await titleInput.inputValue(), '更名后的经营日报')
      await page.waitForFunction(() => document.activeElement?.id === 'scheduled-title')
      await titleInput.fill('未保存的名称')
      await editDialog.getByRole('button', { name: '取消', exact: true }).click()
      await editDialog.waitFor({ state: 'detached' })
      await page.waitForFunction(() => document.activeElement?.textContent?.trim() === '编辑任务')
      assert.equal(await editor.inputValue(), opinion)
      await panel.getByText('经营日报.xlsx', { exact: true }).waitFor()
      await send.click()
      try { await panel.getByText('已增加华东区工作表和同比列。', { exact: true }).waitFor({ timeout: 5000 }) }
      catch (error) { throw new Error(JSON.stringify({ viewport, errors }), { cause: error }) }
      assert.deepEqual(await page.evaluate(() => window.scheduleRoute), { name: 'work', workId: 'work' })
      await panel.getByText('成果核对', { exact: true }).waitFor()
      if (await workList.isVisible()) {
        await workList.getByRole('button', { name: '全部工作，1 项', exact: true }).waitFor()
        await workList.getByRole('button', { name: /^行业周报执行结果，/ }).waitFor()
        assert.equal(await workList.getByRole('button', { name: /^继续处理经营日报，/ }).count(), 0)
      }
      const originalNode = await panel.getByRole('region', { name: '行业研究员 · 生成经营日报' }).boundingBox()
      const firstMessage = await panel.getByText(opinion, { exact: true }).boundingBox()
      assert.ok(originalNode && firstMessage && originalNode.y + originalNode.height <= firstMessage.y,
        JSON.stringify({ viewport, originalNode, firstMessage }))
      assert.equal(await source.evaluate(element => element.scrollWidth > element.clientWidth + 1), false)
      if ([1440, 1280, 390].includes(viewport.width)) {
        await page.screenshot({ path: resolve(screenshots, `scheduled-followup-after-${viewport.width}.png`) })
      }
      const calls = await page.evaluate(() => window.followupCalls)
      const request = { action: 'attach', sessionId: 'followup-files',
        file: { taskId: 'work', nodeId: 'employee-work', deliverableId: 'report' } }
      assert.deepEqual(calls.attachments, retryAttachment ? [request, request] : [request])
      assert.equal(calls.start.length, 1)
      assert.equal(calls.start[0].text, opinion)
      assert.equal(calls.start[0].options.scheduledSourceTaskId, 'work')
      assert.equal(calls.start[0].options.permissions.preset, 'workspace-edit')
      assert.deepEqual(calls.start[0].options.attachmentRefs, [{ attachmentId: 'report-copy', sha256: 'a'.repeat(64) }])
      assert.equal(await source.getByRole('button', { name: '应用到以后每次执行', exact: true }).count(), 0)
      await panel.getByRole('textbox', { name: '给员工的下一句话' }).fill('使用新版做汇报')
      await send.click()
      await panel.getByText('已基于新版整理汇报要点。', { exact: true }).waitFor()
      assert.deepEqual(await page.evaluate(() => window.scheduleRoute), { name: 'work', workId: 'work' })
      assert.deepEqual(await page.evaluate(() => window.followupCalls.continue), [{ taskId: 'followup-work', text: '使用新版做汇报' }])
      const composer = panel.getByRole('textbox', { name: '给员工的下一句话' })
      await composer.fill('保留这条草稿')
      await editSchedule.click()
      await editDialog.waitFor()
      await titleInput.fill('调整后的经营日报')
      await editDialog.getByRole('textbox', { name: '工作目标', exact: true }).fill('生成经营日报，增加同比分析。')
      await editDialog.getByRole('button', { name: '保存', exact: true }).click()
      await editDialog.waitFor({ state: 'detached' })
      await source.getByRole('button', { name: '已保存，待确认启用', exact: true }).waitFor()
      assert.equal(await composer.inputValue(), '保留这条草稿')
      const updated = await page.evaluate(() => ({ definition: window.testData.definitions[0], run: window.testData.occurrences[0], edits: window.counters.edit }))
      assert.equal(updated.edits, 1)
      assert.equal(updated.definition.input.name, '调整后的经营日报')
      assert.equal(updated.definition.input.goal, '生成经营日报，增加同比分析。')
      assert.equal(updated.run.input.name, '经营日报')
      assert.equal(updated.run.input.goal, '生成经营日报')
      await source.getByRole('button', { name: '查看本次执行记录', exact: true }).click()
      await execution.getByRole('heading', { name: '2026/11/20 09:00:00' }).waitFor()
      await page.getByRole('tab', { name: '任务配置', exact: true }).click()
      const requirements = page.getByRole('region', { name: '已保存的产出核对要求', exact: true })
      await requirements.getByText('包含工作表「汇总」', { exact: true }).waitFor()
      await page.getByRole('tab', { name: '执行记录', exact: true }).click()
      await openDetails.waitFor()
      assert.equal(await oldFollowupButton.count(), 0)
      await openDetails.click()
      await panel.getByText('已基于新版整理汇报要点。', { exact: true }).waitFor()
      assert.deepEqual(await page.evaluate(() => window.scheduleRoute), { name: 'work', workId: 'work' })
      assert.equal(await page.evaluate(() => window.followupCalls.start.length), 1)
      assert.deepEqual(errors, [])
      await page.reload()
      await panel.getByText('已基于新版整理汇报要点。', { exact: true }).waitFor()
      await page.evaluate(() => window.scheduleNavigate({ name: 'work', workId: 'followup-work' }))
      await page.waitForFunction(() => window.scheduleRoute.name === 'work' && window.scheduleRoute.workId === 'work')
      await panel.getByText('已基于新版整理汇报要点。', { exact: true }).waitFor()
      assert.equal(await page.getByRole('heading', { name: '继续处理经营日报', exact: true }).count(), 0)
      assert.deepEqual(await page.evaluate(() => window.followupCalls), { attachments: [], start: [], continue: [] })
      await page.close()
      continue
    }
    if (permissionTiersOnly) {
      for (const permissions of [{ preset: 'workspace-edit', approvalMode: 'confirm-each' },
        { preset: 'full-local', approvalMode: 'auto-approve', unattendedFileAccess: true }]) {
        await page.getByRole('button', { name: '手动设置', exact: true }).click()
        const draft = page.getByRole('dialog', { name: '新建定时任务', exact: true })
        const permission = draft.getByLabel('访问权限', { exact: true })
        assert.deepEqual(await permission.locator('option').evaluateAll(options => options.map(option => option.value)), ['workspace-edit', 'full-local'])
        await draft.getByLabel('任务名称', { exact: true }).fill(`Permission fixture ${permissions.preset}`)
        await draft.getByLabel('工作目标', { exact: true }).fill('生成一份报告')
        assert.equal(await draft.getByRole('button', { name: '执行员工', exact: true }).getAttribute('title'), '通用助手')
        await draft.getByRole('button', { name: '选择目录', exact: true }).click()
        await draft.getByLabel('重复频率').selectOption('once')
        await permission.selectOption(permissions.preset === 'workspace-edit' ? 'full-local' : 'workspace-edit')
        await permission.selectOption(permissions.preset)
        await draft.getByRole('button', { name: '保存', exact: true }).click()
        const saved = () => page.evaluate(() => window.testData.definitions.at(-1))
        const editButton = page.getByRole('button', { name: '编辑任务配置', exact: true })
        await editButton.waitFor()
        const created = await saved()
        assert.equal(created.input.mode, 'general')
        assert.deepEqual(created.input.permissions, permissions)
        const displayedPermission = permissions.preset === 'full-local' ? '完全访问' : '在工作目录内创建文件，不修改已有文件'
        await page.getByRole('tabpanel', { name: '任务配置', exact: true }).getByText(displayedPermission, { exact: true }).waitFor()
        await editButton.click()
        const editor = page.getByRole('dialog', { name: '编辑定时任务', exact: true })
        assert.equal(await editor.getByLabel('访问权限', { exact: true }).inputValue(), permissions.preset)
        const nextTime = await page.evaluate(({ scheduledAt, timezone }) => new Intl.DateTimeFormat('sv-SE',
          { timeZone: timezone, dateStyle: 'short', timeStyle: 'short' }).format(scheduledAt + 86400000).replace(' ', 'T'), created.input)
        await editor.getByLabel('执行时间', { exact: true }).fill(nextTime)
        await editor.getByRole('button', { name: '保存', exact: true }).click()
        await editor.waitFor({ state: 'detached' })
        const edited = await saved()
        assert.equal(edited.id, created.id)
        assert.ok(edited.input.scheduledAt > created.input.scheduledAt)
        assert.deepEqual({ ...edited.input, scheduledAt: created.input.scheduledAt }, created.input)
        await page.getByRole('tabpanel', { name: '任务配置', exact: true }).getByText(displayedPermission, { exact: true }).waitFor()
        await page.getByRole('button', { name: '生成工作计划', exact: true }).click()
        await page.getByRole('button', { name: '确认计划并启用', exact: true }).click()
        await page.locator('.ent-sch-detail-head').getByText('已启用', { exact: true }).waitFor()
        assert.deepEqual((await saved()).input.permissions, permissions)
        await page.getByRole('button', { name: '返回首页', exact: true }).click()
      }
      assert.deepEqual(errors, [])
      await page.close()
      continue
    }
    if (dataRangeOnly) {
      await page.getByRole('button', { name: '新建', exact: true }).click()
      await page.getByRole('button', { name: '手动设置', exact: true }).click()
      const draft = page.getByRole('dialog', { name: '新建定时任务', exact: true })
      const draftGoal = draft.getByLabel('工作目标', { exact: true })
      const draftRange = draft.getByRole('group', { name: '数据日期设置', exact: true })
      const saveDraft = draft.getByRole('button', { name: '保存', exact: true })
      const rangeSummary = page.getByRole('region', { name: '调度与数据日期', exact: true })
      assert.equal(await draftRange.count(), 0)
      await draft.getByLabel('任务名称', { exact: true }).fill('自动识别日期报告')
      await draft.getByRole('button', { name: '选择目录', exact: true }).click()
      await draft.getByLabel('重复频率').selectOption('once')
      await draft.getByLabel('执行时区').fill('Asia/Shanghai')
      const firstTime = await page.evaluate(() => new Intl.DateTimeFormat('sv-SE', {
        timeZone: 'Asia/Shanghai', dateStyle: 'short', timeStyle: 'short', hourCycle: 'h23',
      }).format(Date.now() + 86400000).replace(' ', 'T'))
      await draft.getByLabel('执行时间', { exact: true }).fill(firstTime)
      await draftGoal.fill('调研最近一期的双色球开奖情况')
      assert.equal(await draftRange.count(), 0)
      await draftGoal.fill('查12月6日的双色球开奖情况')
      await saveDraft.click()
      await draft.getByRole('alert').filter({ hasText: '数据日期不明确' }).waitFor()
      const clarify = draft.getByRole('button', { name: '确认数据日期', exact: true })
      assert.equal(await clarify.evaluate(element => element === document.activeElement), true)
      assert.equal(await page.evaluate(() => window.counters.create), 0)
      await draftGoal.fill('今天上午九点给我调研前一天的双色球开奖情况')
      await draftRange.getByText('数据日期：本轮日期基准的上一自然日', { exact: true }).waitFor()
      assert.equal(await draft.locator('#scheduled-range-kind').count(), 0)
      await saveDraft.click()
      await draft.waitFor({ state: 'detached' })
      const before = await page.evaluate(() => window.testData.definitions[0])
      assert.deepEqual(before.input.dataRange, { kind: 'calendar', unit: 'day', offset: -1, basis: 'reference' })
      assert.equal(before.enabled, false)
      await page.getByRole('button', { name: '生成工作计划', exact: true }).click()
      await page.getByRole('button', { name: '确认计划并启用', exact: true }).waitFor()
      await rangeSummary.getByText('本轮日期基准的上一自然日', { exact: true }).waitFor()
      await page.getByRole('button', { name: '确认计划并启用', exact: true }).click()
      const more = page.getByRole('button', { name: '更多操作', exact: true })
      await more.click()
      await page.getByRole('menuitem', { name: '暂停后续调度', exact: true }).waitFor()
      await page.keyboard.press('Escape')
      assert.deepEqual(await page.evaluate(() => window.testData.definitions[0].input.dataRange), before.input.dataRange)
      await page.evaluate(() => {
        const task = window.testData.definitions[0]
        window.seedRun('completed')
        window.testData.occurrences[0].resolvedDataRange = { from: Date.parse('2026-12-05T16:00:00Z'), until: Date.parse('2026-12-06T16:00:00Z') }
        window.scheduleNavigate({ name: 'scheduled', taskId: task.id, view: 'configuration' })
      })
      await rangeSummary.getByText('本轮日期基准的上一自然日', { exact: true }).waitFor()
      await page.getByRole('tab', { name: '执行记录', exact: true }).click()
      await page.getByText(/2026\/12\/06 00:00:00 至 2026\/12\/07 00:00:00（不含结束）/).waitFor()
      await page.getByRole('tab', { name: '任务配置', exact: true }).click()
      const edit = page.getByRole('button', { name: '编辑任务配置', exact: true })
      await edit.click()
      const dialog = page.getByRole('dialog', { name: '编辑定时任务', exact: true })
      const kind = dialog.getByLabel('数据日期', { exact: true })
      assert.equal(await kind.count(), 0)
      const timing = await page.evaluate(({ scheduledAt, timezone }) => new Intl.DateTimeFormat('sv-SE', {
        timeZone: timezone, dateStyle: 'short', timeStyle: 'short', hourCycle: 'h23',
      }).format(scheduledAt + 86400000).replace(' ', 'T'), before.input)
      await dialog.getByLabel('执行时间', { exact: true }).fill(timing)
      await dialog.getByRole('button', { name: '保存', exact: true }).click()
      await dialog.waitFor({ state: 'detached' })
      const retimed = await page.evaluate(() => window.testData.definitions[0].input)
      assert.equal(retimed.scheduledAt, before.input.scheduledAt + 86400000)
      assert.deepEqual(retimed.dataRange, before.input.dataRange)
      const editRange = page.getByRole('button', { name: '修改数据日期', exact: true })
      await editRange.click()
      assert.equal(await kind.inputValue(), 'calendar')
      await page.waitForFunction(() => document.activeElement?.id === 'scheduled-range-kind')
      const unit = dialog.getByLabel('自然周期', { exact: true })
      const focusStyle = field => field.evaluate(element => {
        const style = getComputedStyle(element)
        return { visible: element.matches(':focus-visible'), outline: style.outlineStyle, width: style.outlineWidth,
          offset: style.outlineOffset, shadow: style.boxShadow, surface: style.backgroundColor }
      })
      const rest = await focusStyle(unit)
      assert.equal(rest.visible, false)
      await page.keyboard.press('Tab')
      const focused = await focusStyle(unit)
      assert.deepEqual(focused, { visible: true, outline: 'solid', width: '1px', offset: '-1px', shadow: 'none', surface: focused.surface })
      assert.notEqual(focused.surface, rest.surface)
      if (viewport.width === 1440 || viewport.width === 1280) await dialog.screenshot({ path: resolve(screenshots, `data-range-focus-${viewport.width}.png`) })
      await page.keyboard.press('Tab')
      assert.deepEqual(await focusStyle(unit), rest)
      assert.equal(await dialog.getByLabel('向前推几个周期（0 为本期）').inputValue(), '1')
      await kind.selectOption('fixed')
      const from = dialog.getByLabel('开始日期', { exact: true })
      const through = dialog.getByLabel('结束日期（含）', { exact: true })
      await from.fill('2026-12-05')
      await through.fill('2026-12-06')
      await kind.focus()
      await page.keyboard.press('Tab')
      const focusedDate = await focusStyle(from)
      assert.deepEqual(focusedDate, { ...focused, surface: focusedDate.surface })
      assert.equal(await dialog.locator('.ent-sch-data-range').evaluate(element => element.scrollWidth <= element.clientWidth + 1), true)
      await dialog.getByRole('button', { name: '保存', exact: true }).click()
      await rangeSummary.getByText('2026-12-05 至 2026-12-06（含）', { exact: true }).waitFor()
      await editRange.click()
      assert.equal(await from.inputValue(), '2026-12-05')
      await kind.selectOption('')
      await dialog.getByRole('button', { name: '保存', exact: true }).click()
      await dialog.waitFor({ state: 'detached' })
      assert.equal(await page.evaluate(() => window.testData.definitions[0].input.dataRange), undefined)
      assert.equal(await rangeSummary.count(), 0)
      if (viewport.width === 1440) {
        await page.evaluate(() => window.scheduleNavigate({ name: 'scheduled', view: 'new' }))
        await draft.getByLabel('任务名称', { exact: true }).fill('保留原文的日期报告')
        await draft.getByRole('button', { name: '选择目录', exact: true }).click()
        await draft.getByLabel('重复频率').selectOption('once')
        await draftGoal.fill('分析昨天或上周的订单')
        await clarify.click()
        await draft.getByRole('button', { name: '仅保留工作目标原文', exact: true }).click()
        await saveDraft.click()
        await draft.waitFor({ state: 'detached' })
        const saved = await page.evaluate(() => window.testData.definitions.at(-1).input)
        assert.equal(saved.dataRange, undefined)
        assert.equal(saved.goal, '分析昨天或上周的订单')
      }
      assert.deepEqual(errors, [])
      await page.close()
      continue
    }
    if (creationDeletionOnly) {
      await page.getByRole('button', { name: '新建任务', exact: true }).first().waitFor()
      await page.evaluate(async () => {
        const request = { requestId: '11111111-1111-4111-8111-111111111111', message: '每天生成一份报告', modelId: 'test-model', workDir: 'D:/reports', timezone: 'Asia/Shanghai', permissions: { preset: 'workspace-edit', approvalMode: 'confirm-each' } }
        const { data: completed } = await window.electronAPI.submitScheduledCreation(request)
        const message = '每日金价日报需要调整'
        window.testData.creations.push({ ...completed, id: '33333333-3333-4333-8333-333333333333', fromConversation: true,
          stage: 'blocked', request: { ...completed.request, message }, messages: [{ role: 'user', content: message }],
          definitionId: null, definitionInput: null,
          interpretation: { ...completed.interpretation, status: 'blocked', reasons: [{ code: 'MODEL_NOT_ALLOWED', message: '未获定时模型授权。' }] } })
        void window.electronAPI.submitScheduledCreation({ ...request, requestId: '22222222-2222-4222-8222-222222222222', message: '保持规划：每天整理资料' })
        window.scheduleNavigate({ name: 'scheduled', view: 'creations' })
      })
      const dialog = page.locator('.feedback-dialog')
      const blocked = page.getByRole('article').filter({ hasText: '每日金价日报需要调整' })
      await blocked.getByRole('status').filter({ hasText: '需要调整' }).waitFor()
      const blockedRemove = blocked.getByRole('button', { name: '删除记录', exact: true })
      const blockedHint = blocked.getByText('创建尚未结束，暂不可删除。', { exact: true })
      await blockedHint.waitFor()
      assert.equal(await blockedRemove.isDisabled(), true)
      assert.equal(await blockedRemove.getAttribute('aria-describedby'), await blockedHint.getAttribute('id'))
      await blockedRemove.evaluate(button => button.click())
      assert.equal(await dialog.count(), 0)
      await blocked.getByRole('button', { name: '取消创建', exact: true }).click()
      await blockedHint.waitFor({ state: 'detached' })
      assert.equal(await blockedRemove.isEnabled(), true)
      await blockedRemove.click()
      await blocked.waitFor({ state: 'detached' })
      const active = page.getByRole('article', { name: '创建任务：自然语言报告' }).filter({ hasText: '保持规划：每天整理资料' })
      const activeRemove = active.getByRole('button', { name: '删除记录', exact: true })
      const hint = active.getByText('创建中暂不可删除，可等待完成或取消创建。', { exact: true })
      await activeRemove.waitFor()
      await hint.waitFor()
      assert.equal(await activeRemove.isDisabled(), true)
      assert.equal(await activeRemove.getAttribute('aria-describedby'), await hint.getAttribute('id'))
      assert.ok(await active.evaluate(element => element.scrollWidth <= element.clientWidth + 1))
      await activeRemove.evaluate(button => button.click())
      assert.equal(await dialog.count(), 0)
      await active.getByRole('button', { name: '取消创建', exact: true }).click()
      await active.getByText('已取消创建', { exact: true }).waitFor()
      await hint.waitFor({ state: 'detached' })
      assert.equal(await activeRemove.isEnabled(), true)
      await activeRemove.click()
      await active.waitFor({ state: 'detached' })
      const record = page.getByRole('article', { name: '创建任务：自然语言报告' }).filter({ hasText: '每天生成一份报告' })
      const remove = record.getByRole('button', { name: '删除记录', exact: true })
      await remove.waitFor()
      assert.ok(await remove.evaluate(button => Math.abs(button.getBoundingClientRect().right - button.closest('footer').getBoundingClientRect().right) < 2))
      await remove.click()
      await record.waitFor({ state: 'detached' })
      assert.equal(await page.evaluate(() => window.counters.deleteCreation), 3)
      assert.equal(await dialog.count(), 0)
      const empty = page.getByRole('status').filter({ hasText: '暂无创建进度' })
      await empty.waitFor()
      await page.evaluate(() => window.switchScope('reopen'))
      await empty.waitFor()
      const taskMenu = page.getByRole('region', { name: '已启用的定时任务' }).getByRole('button', { name: '更多操作：自然语言报告' })
      await taskMenu.click()
      await page.getByRole('menuitem', { name: '立即执行', exact: true }).click()
      await page.waitForFunction(() => window.scheduleRoute.runId === 'manual-run')
      await page.getByRole('tab', { name: '执行记录', exact: true }).waitFor()
      assert.equal(await page.evaluate(() => window.counters.runNow), 1)
      assert.equal(await dialog.count(), 0)
      await taskMenu.click()
      await page.getByRole('menuitem', { name: '删除任务', exact: true }).click()
      await page.waitForFunction(() => window.testData.definitions[0]?.deleted === true)
      assert.equal(await page.evaluate(() => window.counters.deleteTask), 1)
      assert.equal(await dialog.count(), 0)
      assert.deepEqual(errors, [])
      await page.close()
      continue
    }
    if (defaultWorkspaceOnly) {
      const send = page.getByRole('button', { name: '创建并启用定时任务', exact: true })
      const goal = page.getByLabel('定时任务工作内容', { exact: true })
      await goal.fill('每天早上九点整理一份行业日报。')
      assert.equal(await send.isDisabled(), true, 'A missing directory must still block submission')
      await page.evaluate(() => window.dispatchEvent(new CustomEvent('default-workspace-directory-changed', { detail: 'D:/default-reports' })))
      await page.locator('.ent-sch-home-compose .ent-rs-directory[title="D:/default-reports"]').waitFor()
      assert.equal(await send.isEnabled(), true, 'The displayed default directory must enable submission')
      await send.click()
      await page.waitForFunction(() => window.creationCalls.length === 1)
      assert.equal(await page.evaluate(() => window.creationCalls[0].workDir), 'D:/default-reports')

      await page.goto(`http://127.0.0.1:${server.address().port}/?default-workspace=D:/saved-reports`)
      await page.locator('.ent-sch-home-compose .ent-rs-directory[title="D:/saved-reports"]').waitFor()
      await goal.fill('每天早上九点整理另一份行业日报。')
      assert.equal(await send.isEnabled(), true, 'A saved default directory must enable submission')
      await page.screenshot({ path: resolve(screenshots, `default-workspace-${viewport.width}.png`), fullPage: true })
      await send.click()
      await page.waitForFunction(() => window.creationCalls.length === 1)
      assert.equal(await page.evaluate(() => window.creationCalls[0].workDir), 'D:/saved-reports')
      await page.locator('.ent-sch-home-compose .ent-rs-directory').click()
      await page.evaluate(() => window.dispatchEvent(new CustomEvent('default-workspace-directory-changed', { detail: 'D:/changed-default' })))
      await goal.fill('每天早上九点整理第三份行业日报。')
      await send.click()
      await page.waitForFunction(() => window.creationCalls.length === 2)
      assert.equal(await page.evaluate(() => window.creationCalls[1].workDir), 'D:/客户资料/报告成果/包含较长路径的目录/项目资料', 'A default change must not replace an explicit directory')

      await page.goto(`http://127.0.0.1:${server.address().port}/?defer-workspace`)
      await page.getByRole('button', { name: '选择目录', exact: true }).click()
      await page.evaluate(() => { for (const resolve of window.pendingDefaultDirectories) resolve({ success: true, path: 'D:/late-default' }); })
      await goal.fill('每天早上九点整理第四份行业日报。')
      await send.click()
      await page.waitForFunction(() => window.creationCalls.length === 1)
      assert.equal(await page.evaluate(() => window.creationCalls[0].workDir), 'D:/客户资料/报告成果/包含较长路径的目录/项目资料', 'A delayed default read must not replace an explicit directory')
      assert.deepEqual(errors, [])
      await page.close()
      continue
    }
    if (outputDirectoryOnly) {
      await page.getByRole('button', { name: '手动设置', exact: true }).click()
      const editor = page.getByRole('dialog', { name: '新建定时任务' })
      await editor.getByRole('button', { name: '选择产出目录', exact: true }).click()
      const confirmation = editor.getByRole('checkbox', { name: '允许此定时任务每次将成果保存到该目录，不覆盖已有文件' })
      assert.equal(await confirmation.isChecked(), false)
      await confirmation.check()
      await editor.getByRole('button', { name: '清除', exact: true }).click()
      assert.equal(await confirmation.count(), 0)
      assert.deepEqual(errors, [])
      await page.close()
      continue
    }
    if (groupingOnly) {
      await page.getByRole('button', { name: '新建任务', exact: true }).first().waitFor()
      await page.evaluate(async () => {
        const request = { requestId: '12345678-1234-4234-8234-123456789abc', message: '每天整理资料', modelId: 'test-model', workDir: 'D:/reports', timezone: 'Asia/Shanghai', permissions: { preset: 'workspace-edit', approvalMode: 'confirm-each' } }
        await window.electronAPI.submitScheduledCreation(request)
        const item = window.testData.definitions[0]
        item.input = { ...item.input, scheduledAt: Date.now() - 3600000, recurrence: { frequency: 'once', interval: 1 } }
        window.seedRun('completed')
      })
      const sidebar = page.getByRole('complementary', { name: '定时任务导航' })
      assert.deepEqual((await sidebar.locator('summary').allTextContents()).map(text => text.replace(/\d+$/, '')), ['已启用', '未启用', '历史记录'])
      await sidebar.locator('summary').filter({ hasText: '历史记录' }).click()
      const history = sidebar.getByRole('region', { name: '历史记录的定时任务' })
      await history.getByRole('button', { name: /自然语言报告.*已结束/ }).click()
      await page.getByRole('tab', { name: '任务配置', exact: true }).click()
      await page.getByRole('button', { name: '编辑任务配置', exact: true }).click()
      const editor = page.getByRole('dialog', { name: '编辑定时任务', exact: true })
      const nextTime = await page.evaluate(() => new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai', dateStyle: 'short', timeStyle: 'short' }).format(Date.now() + 86400000).replace(' ', 'T'))
      await editor.getByLabel('执行时间', { exact: true }).fill(nextTime)
      await editor.getByRole('button', { name: '保存', exact: true }).click()
      const pending = sidebar.getByRole('region', { name: '未启用的定时任务' }).getByRole('button', { name: /自然语言报告.*待启用/ })
      await pending.waitFor()
      assert.equal(await pending.getAttribute('aria-current'), 'page')
      assert.ok((await pending.textContent()).includes(nextTime.replace('T', ' ')))
      assert.equal(await history.getByRole('button', { name: /自然语言报告/ }).count(), 0)
      await sidebar.getByRole('button', { name: '搜索定时任务', exact: true }).click()
      await sidebar.getByRole('searchbox').fill('自然语言报告')
      await pending.waitFor()
      await page.evaluate(() => { window.rejectEnable = true })
      await page.getByRole('button', { name: '确认计划并启用', exact: true }).click()
      await page.getByRole('alert').getByText('测试：启用暂不可用', { exact: true }).waitFor()
      assert.equal(await pending.getAttribute('aria-current'), 'page')
      await page.getByRole('button', { name: '确认计划并启用', exact: true }).click()
      const enabled = sidebar.getByRole('region', { name: '已启用的定时任务' }).getByRole('button', { name: /^自然语言报告/ })
      await enabled.waitFor()
      assert.equal(await enabled.getAttribute('aria-current'), 'page')
      assert.equal(await pending.count(), 0)
      await page.getByRole('tab', { name: '执行记录', exact: true }).click()
      await page.getByRole('tabpanel', { name: '执行记录' }).getByText('已完成', { exact: true }).first().waitFor()
      assert.deepEqual(errors, [])
      await page.close()
      continue
    }
    if (historyLabelsOnly) {
      await page.getByRole('group', { name: '任务状态' }).waitFor()
      await page.evaluate(async () => {
        const api = window.electronAPI
        const input = { name: '很长的定时任务名称'.repeat(10), goal: '汇总销售数据', subscriptionId: 'employee', modelId: 'test-model', workDir: 'D:/reports', scheduledAt: Date.now() + 3600000, timezone: 'Asia/Shanghai', permissions: { preset: 'workspace-edit', approvalMode: 'confirm-each' } }
        await api.createScheduledTask({ requestId: 'ended-task', input })
        await api.planScheduledTask({ id: 'ended-task', expectedRevision: 1 })
        window.testData.definitions[0].input.scheduledAt = Date.now() - 3600000
        window.seedRun('failed')
        const failed = window.testData.occurrences[0]
        window.testData.occurrences.push({ ...structuredClone(failed), id: 'run-uncertain', taskId: 'uncertain-work',
          scheduledAt: failed.scheduledAt - 2 * 3600000, finishedAt: Date.now() })
        failed.error = { code: 'EXECUTION_FAILED', message: '文件交付失败', action: 'fail' }
        failed.operations = [
          { key: '1'.repeat(64), tool: 'scheduled_file_publish', target: '行业报告.docx', status: 'succeeded' },
          { key: '2'.repeat(64), tool: 'qqmail_execute', status: 'succeeded', delivery: { action: 'message.send', target: 'test@example.com', confirmation: 'submitted' } },
        ]
        window.testData.occurrences.push({ ...structuredClone(failed), id: 'run-cancelled', taskId: 'cancelled-work',
          status: 'cancelled', scheduledAt: failed.scheduledAt - 3600000, finishedAt: Date.now(),
          error: { code: 'REVIEW_ACKNOWLEDGED', message: '用户已核查并关闭本次执行，未重新执行任务。', action: 'blocked' } })
        await api.createScheduledTask({ requestId: 'deleted-draft', input: { ...input, name: '已删除的草稿' } })
        await api.deleteScheduledTask({ id: 'deleted-draft', expectedRevision: 1 })
        const deletedDefinition = window.testData.definitions.find(item => item.id === 'deleted-draft')
        window.testData.occurrences.push({ ...structuredClone(window.testData.occurrences[0]), id: 'deleted-task-run',
          definitionId: deletedDefinition.id, revision: deletedDefinition.revision, scheduledAt: Date.now() - 1800000,
          input: structuredClone(deletedDefinition.input), status: 'completed', finishedAt: Date.now() })
        window.switchScope('history-fixture')
      })
      const pausedFilter = page.getByRole('button', { name: /^已暂停\s*1$/ })
      const historyList = page.getByRole('region', { name: '定时任务列表', exact: true })
      await pausedFilter.press('Enter')
      const ended = historyList.getByRole('article', { name: /很长的定时任务名称/ })
      const deleted = historyList.getByRole('article', { name: '已删除的草稿', exact: true })
      const badge = ended.getByText('已结束', { exact: true })
      await badge.waitFor()
      const rowBox = await ended.boundingBox(), badgeBox = await badge.boundingBox()
      assert.ok(rowBox && badgeBox && badgeBox.x >= rowBox.x && badgeBox.x + badgeBox.width <= Math.min(rowBox.x + rowBox.width, viewport.width) + 1)
      assert.equal(await deleted.count(), 0)
      assert.equal(await deleted.count(), 0)
      await page.getByRole('button', { name: /^已删除\s*1$/ }).click()
      await deleted.waitFor()
      await deleted.getByText('已删除', { exact: true }).waitFor()
      assert.equal(await ended.count(), 0)
      await pausedFilter.click()
      await ended.waitFor()
      assert.equal(await page.getByRole('dialog', { name: '编辑定时任务', exact: true }).count(), 0)
      await page.getByRole('button', { name: '运行记录', exact: true }).click()
      const records = page.getByRole('region', { name: '运行记录表格', exact: true })
      assert.deepEqual(await records.getByRole('columnheader').allTextContents(), ['任务名称', '状态', '运行时间', '耗时', '触发方式'])
      const deletedRun = page.getByRole('row', { name: /已删除的草稿.*已完成/ })
      await deletedRun.waitFor()
      await deletedRun.getByRole('button').press('Enter')
      await page.getByRole('heading', { name: '已删除的草稿', exact: true }).waitFor()
      await page.getByRole('button', { name: '返回运行记录', exact: true }).click()
      const failedRunsInTable = records.getByRole('row', { name: /很长的定时任务名称.*执行失败/ })
      await failedRunsInTable.first().locator('.ent-sch-status').click()
      await page.waitForFunction(() => window.scheduleRoute.name === 'work' && window.scheduleRoute.workId === 'work')
      await page.getByRole('heading', { name: '行业周报执行结果', exact: true }).waitFor()
      const historyToggle = page.getByRole('button', { name: '定时任务详情', exact: true })
      if (await historyToggle.getAttribute('aria-expanded') === 'false') await historyToggle.click()
      const workHistory = page.getByRole('complementary', { name: '定时任务详情', exact: true })
      await workHistory.getByRole('button', { name: /执行失败/, pressed: true }).waitFor()
      await page.evaluate(() => window.scheduleNavigate({ name: 'scheduled', view: 'runs' }))
      await failedRunsInTable.last().locator('time').click()
      await page.waitForFunction(() => window.scheduleRoute.runId === 'run-uncertain')
      await page.getByRole('tabpanel', { name: '执行记录', exact: true }).getByText('执行失败', { exact: true }).first().waitFor()
      const runList = page.getByRole('group', { name: '执行时间点', exact: true })
      const details = page.getByRole('region', { name: '本次执行详情', exact: true })
      const failedRuns = runList.getByRole('button', { name: /执行失败/ })
      await failedRuns.first().click()
      const assessment = details.getByRole('region', { name: '操作执行记录' })
      await assessment.getByText('已完成或已提交的操作（2 项）', { exact: true }).click()
      await assessment.getByText('已交付', { exact: true }).waitFor()
      await assessment.getByText('已提交', { exact: true }).waitFor()
      assert.equal(await assessment.getByRole('button').count(), 0)
      assert.equal(await assessment.evaluate(element => element.scrollWidth <= element.clientWidth + 1), true)
      assert.equal(await details.evaluate(element => element.scrollWidth <= element.clientWidth + 1), true)
      const listBox = await runList.boundingBox(), detailsBox = await details.boundingBox()
      if (viewport.width === 1440) assert.ok(listBox.x + listBox.width < detailsBox.x)
      if (viewport.width === 390) assert.ok(listBox.y + listBox.height < detailsBox.y)
      const snapshot = details.getByText('本次执行的配置快照', { exact: true })
      await snapshot.click()
      await details.getByRole('region', { name: '只读工作计划', exact: true }).waitFor()
      await snapshot.click()
      await failedRuns.last().click()
      await details.getByText('执行已中断或结果无法确认，本次未自动重跑。', { exact: true }).waitFor()
      for (const name of ['核查后关闭本次执行', '停止本次执行']) {
        assert.equal(await details.getByRole('button', { name, exact: true }).count(), 0)
      }
      for (const [source, sourceRunId] of [[failedRuns.last(), 'run-uncertain'], [failedRuns.first(), 'run-failed'], [runList.getByRole('button', { name: /已取消/ }), 'run-cancelled']]) {
        await source.click()
        assert.equal(await details.getByRole('button', { name: '停止本次执行', exact: true }).count(), 0)
        await details.getByRole('button', { name: '立即重试', exact: true }).click()
        await details.getByRole('heading', { name: /手动重试/ }).waitFor()
        await details.getByText('等待执行', { exact: true }).waitFor()
        await details.getByRole('button', { name: '停止本次执行', exact: true }).waitFor()
        assert.match(await runList.getByRole('button').first().textContent(), /手动重试/)
        assert.equal(await runList.getByRole('button').first().getAttribute('aria-pressed'), 'true')
        assert.equal(await page.evaluate(() => window.testData.occurrences.at(-1).manualRetry.sourceRunId), sourceRunId)
        await source.click()
        assert.equal(await details.getByRole('button', { name: '立即重试', exact: true }).count(), 0)
        await details.getByRole('button', { name: '查看重试记录', exact: true }).click()
        await details.getByRole('heading', { name: /手动重试/ }).waitFor()
      }
      assert.deepEqual(errors, [])
      await page.close()
      continue
    }
    await page.evaluate(() => window.openWorkSchedule())
    const imported = page.getByRole('dialog', { name: '加入定时任务', exact: true })
    await imported.getByRole('button', {name:'创建并启用',exact:true}).waitFor()
    await page.waitForFunction(() => !document.querySelector('.ent-sch-work-modal fieldset').disabled)
    assert.equal(await imported.getByLabel('任务标题', {exact:true}).inputValue(), '原工作标题')
    assert.equal(await imported.getByLabel('重复频率', {exact:true}).inputValue(), 'once')
    const expectedTomorrow = await page.evaluate(() => { const value = new Date(); value.setDate(value.getDate()+1); const pad=n=>String(n).padStart(2,'0'); return value.getFullYear()+'-'+pad(value.getMonth()+1)+'-'+pad(value.getDate())+'T'+pad(value.getHours())+':'+pad(value.getMinutes()); })
    assert.equal(await imported.getByLabel('执行时间', {exact:true}).inputValue(), expectedTomorrow)
    assert.equal(await imported.locator('textarea').count(), 0)
    assert.equal(await imported.getByRole('combobox', {name:'模型',exact:true}).count(), 0)
    const importBounds = await imported.boundingBox()
    assert.ok(importBounds && importBounds.x >= 0 && importBounds.y >= 0 && importBounds.x+importBounds.width <= viewport.width+1 && importBounds.y+importBounds.height <= viewport.height+1)
    await page.screenshot({path:resolve(screenshots, 'work-import-'+viewport.width+'.png'),fullPage:true})
    await imported.getByLabel('任务标题', {exact:true}).fill('复制的定时报告')
    await page.evaluate(() => { window.loseWorkResponse = true })
    await imported.getByRole('button', {name:'创建并启用',exact:true}).click()
    await imported.getByRole('alert').waitFor()
    assert.equal(await imported.getByLabel('任务标题', {exact:true}).isDisabled(), true)
    await imported.getByRole('button', {name:'取消',exact:true}).click()
    await page.evaluate(() => window.openWorkSchedule())
    await imported.getByRole('button', {name:'核对并重试',exact:true}).click()
    await imported.waitFor({state:'detached'})
    assert.deepEqual(await page.evaluate(() => ({count:window.testData.definitions.length,same:JSON.stringify(window.workScheduleCalls[0])===JSON.stringify(window.workScheduleCalls[1]),plans:window.counters.plan})), {count:1,same:true,plans:0})
    await page.getByRole('button',{name:'编辑任务配置',exact:true}).click()
    const sourceEdit = page.getByRole('dialog',{name:'编辑定时任务',exact:true})
    assert.equal(await sourceEdit.locator('textarea').count(),0)
    await sourceEdit.getByLabel('任务标题',{exact:true}).fill('修改后的定时报告')
    await sourceEdit.getByRole('button',{name:'保存并启用',exact:true}).click()
    await sourceEdit.waitFor({state:'detached'})
    assert.equal(await page.evaluate(() => window.testData.definitions.length),1)
    await page.evaluate(() => { window.testData.definitions=[]; window.scheduleNavigate({name:'scheduled'}); window.switchScope('after-import') })
    await page.locator('.ent-sch-sidebar .ent-sch-nav-task').waitFor({state:'detached'})
    const openComposer = async () => {
      if (!await page.getByLabel('定时任务工作内容', { exact: true }).isVisible()) await page.getByRole('button', { name: '新建任务', exact: true }).first().click()
      await page.getByLabel('定时任务工作内容', { exact: true }).waitFor()
      assert.equal(await page.getByRole('dialog', { name: '新建定时任务', exact: true }).count(), 0)
    }
    const openManual = async () => { await openComposer(); await page.getByRole('button', { name: '手动设置', exact: true }).click() }
    await openComposer()
    assert.equal(await page.locator('.ent-sch-home-compose').count(), 1)
    assert.equal(await page.getByText('管理周期工作与下一次执行时间', { exact: true }).count(), 0)
    assert.equal(await page.getByText('还没有定时任务', { exact: true }).count(), 0)
    await page.screenshot({ path: resolve(screenshots, `workspace-empty-${viewport.width}.png`), fullPage: true })
    const homeGoal = page.getByLabel('定时任务工作内容', { exact: true })
    const checkHomeLayout = async () => {
      const pane = await page.locator('.ent-sch-main-pane').boundingBox()
      const composer = await page.locator('.ent-sch-home-compose').boundingBox()
      const content = await page.locator('.ent-sch-home-content').boundingBox()
      assert.ok(pane && composer && content)
      assert.ok(content.y + content.height <= composer.y + 1)
      assert.ok(pane.y + pane.height - composer.y - composer.height <= 29)
      assert.ok(composer.y + composer.height <= viewport.height + 1)
      await page.waitForFunction(() => {
        const image = document.querySelector('.ent-sch-clock')
        return image?.complete && image.naturalWidth === 112 && image.naturalHeight === 112
      })
      const icon = await page.locator('.ent-sch-clock').boundingBox()
      const examples = await page.getByRole('region', { name: '定时任务示例', exact: true }).boundingBox()
      assert.ok(icon && examples && examples.y >= icon.y + icon.height)
      const centers = await page.locator('.ent-sch-home-compose').locator('.ent-model-trigger, .ent-rs-directory, .ent-rs-permission, .ent-rs-approval').evaluateAll(elements => elements.map(element => {
        const box = element.getBoundingClientRect()
        return box.y + box.height / 2
      }))
      assert.equal(centers.length, 4)
      assert.ok(Math.max(...centers) - Math.min(...centers) < 2, JSON.stringify(centers))
      assert.ok(await page.locator('.ent-sch-main-pane').evaluate(element => element.scrollWidth <= element.clientWidth + 1))
    }
    if (!creationNavigationOnly && !wechatPreviewOnly) await checkHomeLayout()
    const modelControl = container => container.getByRole('combobox', { name: '模型', exact: true })
    const modelValue = async container => (await modelControl(container).textContent()).trim()
    const selectModel = async (container, value) => {
      await modelControl(container).click()
      const search = page.getByRole('textbox', { name: '搜索模型', exact: true })
      await search.fill(value)
      const option = page.locator('.ent-model-options [role="option"]').filter({ hasText: value })
      await option.click({ timeout: 5000 })
      assert.equal(await modelValue(container), value)
    }
    await homeGoal.waitFor()
    await homeGoal.fill('每天生成一份文档，将该文件发送到当前绑定微信。')
    await page.getByText('发送到绑定微信：一份成果文件', { exact: true }).waitFor()
    await homeGoal.fill('每天生成一份文档，不要发到微信。')
    await page.getByText('发送到绑定微信：一份成果文件', { exact: true }).waitFor({ state: 'detached' })
    await homeGoal.clear()
    if (wechatPreviewOnly) { await page.close(); continue }
    const checkControls = async (container, automatic, natural = false) => {
      assert.equal(await container.getByLabel('执行员工', { exact: true }).count(), automatic ? 0 : 1)
      assert.equal(await container.getByLabel('任务模式', { exact: true }).count(), natural ? 0 : 1)
      assert.equal(await container.getByLabel('规划员工', { exact: true }).count(), 0)
      const model = modelControl(container)
      assert.equal(await model.evaluate(element => element.closest('.ent-sch-execution-selects') !== null), true)
      assert.equal(await container.locator('.ent-rs-inline').evaluate(element => getComputedStyle(element).marginLeft), '0px')
      const backgrounds = await container.locator('.ent-sch-execution-selects .ent-rs-compact').evaluateAll(elements => elements.map(element => getComputedStyle(element).backgroundColor))
      assert.ok(backgrounds.every(color => color === backgrounds[0] && color !== 'rgba(0, 0, 0, 0)'), JSON.stringify(backgrounds))
      if (viewport.width > 760 && !natural) {
        const previous = await container.locator(automatic ? '.ent-sch-mode' : '.ent-sch-employee').boundingBox()
        const current = await model.boundingBox()
        assert.ok(Math.abs(current.y - previous.y) < 2 && current.x - previous.x - previous.width <= 16, JSON.stringify({ previous, current }))
      }
    }
    const checkControlFocus = async (container, automatic, natural = false) => {
      const controls = [
        container.getByLabel(natural ? '执行方式' : '任务模式', { exact: true }),
        ...(automatic ? [] : [container.getByLabel('执行员工', { exact: true })]),
        modelControl(container),
      ]
      for (const control of controls) if (await control.isEnabled()) await checkKeyboardExecutionFocus(page, control)
    }
    await checkControls(page.locator('.ent-sch-home-compose'), false, true)
    await checkControlFocus(page.locator('.ent-sch-home-compose'), false, true)
    await page.screenshot({ path: resolve(screenshots, `controls-home-${viewport.width}.png`), fullPage: true })
    assert.equal(await page.getByRole('heading', { name: '安排任务', exact: true }).count(), 1)
    assert.equal(await page.getByRole('button', { name: '全部任务', exact: true }).count(), 0)
    assert.equal(await page.locator('.ent-scroll').evaluate(element => getComputedStyle(element).backgroundColor), 'rgba(0, 0, 0, 0)')
    assert.equal(await page.getByRole('region', { name: '已启用的定时任务', exact: true }).count(), 0)
    assert.equal(await page.getByRole('region', { name: '未启用的定时任务', exact: true }).count(), 0)
    assert.equal(await page.getByRole('region', { name: '定时任务示例', exact: true }).count(), 1)
    assert.equal(await page.getByRole('button', { name: '创建并启用定时任务', exact: true }).isDisabled(), true)
    await page.getByRole('button', { name: '使用示例：行业日报', exact: true }).click()
    assert.match(await homeGoal.inputValue(), /每个工作日早上 9 点/)
    assert.equal(await homeGoal.evaluate(element => element === element.ownerDocument.activeElement), true)
    assert.equal(await modelValue(page), 'test-model')
    await modelControl(page).click()
    const homePickerBounds = await page.getByRole('dialog', { name: '选择模型', exact: true }).boundingBox()
    assert.ok(homePickerBounds && homePickerBounds.x >= 0 && homePickerBounds.y >= 0
      && homePickerBounds.x + homePickerBounds.width <= viewport.width + 1
      && homePickerBounds.y + homePickerBounds.height <= viewport.height + 1, JSON.stringify(homePickerBounds))
    await page.screenshot({ path: resolve(screenshots, `home-model-picker-${viewport.width}.png`), fullPage: true })
    assert.deepEqual(await page.locator('.ent-model-options [role="option"]').evaluateAll(options => options.map(option => option.textContent)), ['暂不选择', 'test-model', 'alternate-model'])
    await page.getByRole('option', { name: 'alternate-model', exact: true }).click()
    await page.getByRole('button', { name: '选择目录', exact: true }).click()
    await page.getByLabel('访问权限', { exact: true }).selectOption('full-local')
    await homeGoal.fill('保留我的工作要求')
    await openManual()
    const manualDraft = page.getByRole('dialog', { name: '新建定时任务', exact: true })
    await manualDraft.waitFor()
    await manualDraft.getByRole('button', { name: '取消', exact: true }).click()
    await manualDraft.waitFor({ state: 'detached' })
    await openComposer()
    assert.equal(await homeGoal.inputValue(), '保留我的工作要求')
    assert.equal(await modelValue(page), 'alternate-model')
    assert.equal(await page.getByLabel('访问权限', { exact: true }).inputValue(), 'full-local')
    assert.match(await page.locator('.ent-sch-home-compose .ent-rs-directory').textContent(), /项目资料/)
    await page.getByRole('button', { name: '使用示例：销售周报', exact: true }).click()
    await page.getByRole('alertdialog', { name: '替换当前内容？', exact: true }).waitFor()
    await page.getByRole('button', { name: '保留内容', exact: true }).click()
    assert.equal(await homeGoal.inputValue(), '保留我的工作要求')
    await page.getByRole('button', { name: '使用示例：销售周报', exact: true }).click()
    await page.getByRole('button', { name: '替换内容', exact: true }).click()
    assert.match(await homeGoal.inputValue(), /Excel 汇总表/)
    assert.equal(await page.getByLabel('访问权限', { exact: true }).inputValue(), 'full-local')
    await page.screenshot({ path: resolve(screenshots, `home-empty-${viewport.width}.png`), fullPage: true })
    const creationDetails = page.getByRole('region', { name: '定时任务内容', exact: true }).getByRole('region', { name: '定时任务创建进度', exact: true })
    await page.getByRole('button', { name: '创建并启用定时任务', exact: true }).click()
    await creationDetails.waitFor()
    assert.equal(await page.getByRole('button', { name: '创建进度', exact: true }).getAttribute('aria-current'), 'page')
    assert.equal(await page.getByRole('dialog', { name: '新建定时任务', exact: true }).count(), 0)
    await creationDetails.getByText('已创建并启用', { exact: true }).waitFor()
    await openComposer()
    if (!creationNavigationOnly) await checkHomeLayout()
    await page.waitForFunction(() => document.querySelector('#schedule-home-goal')?.value === '')
    assert.equal(await homeGoal.inputValue(), '')
    assert.equal(await page.evaluate(() => window.testData.definitions.length), 1)
    const firstRequest = await page.evaluate(() => window.creationCalls[0])
    assert.equal(firstRequest.modelId, 'alternate-model')
    assert.equal(firstRequest.workDir, 'D:/客户资料/报告成果/包含较长路径的目录/项目资料')
    assert.deepEqual(firstRequest.permissions, { preset: 'full-local', approvalMode: 'auto-approve', unattendedFileAccess: true })
    assert.equal('mode' in firstRequest || 'subscriptionId' in firstRequest, false)
    assert.deepEqual(firstRequest.execution, { mode: 'general' })
    assert.equal('knowledge' in firstRequest, false)
    const openCreations = async () => {
      await page.getByRole('button', { name: '创建进度', exact: true }).click()
      await creationDetails.waitFor()
      assert.equal(await page.getByRole('button', { name: '创建进度', exact: true }).getAttribute('aria-current'), 'page')
      assert.equal(await page.locator('.ent-sch-home-compose, .ent-sch-welcome').count(), 0)
      assert.ok(await page.locator('.ent-sch-main-pane').evaluate(element => element.scrollWidth <= element.clientWidth + 1))
    }
    await openCreations()
    await creationDetails.getByText('已创建并启用', { exact: true }).waitFor()
    await page.screenshot({ path: resolve(screenshots, `creation-completed-${viewport.width}.png`), fullPage: true })
    await page.getByRole('button', { name: '查看执行记录', exact: true }).click()
    await page.getByRole('tab', { name: '执行记录', exact: true }).waitFor()
    await page.evaluate(() => { window.testData.definitions[0].input.recurrence = { frequency: 'once', interval: 1 }; window.seedRun('completed') })
    await page.getByRole('button', { name: '返回首页', exact: true }).click()
    assert.equal(await creationDetails.count(), 0)
    await openCreations()
    await creationDetails.getByRole('button', { name: '查看执行记录', exact: true }).click()
    if (!creationNavigationOnly) {
      await page.getByRole('button', { name: '查看工作详情与成果', exact: true }).click()
      await page.getByRole('heading', { name: '行业周报执行结果', exact: true }).waitFor()
      await page.getByRole('button', { name: '查看产出结果', exact: true }).click()
      await page.getByText('行业报告.docx', { exact: true }).waitFor()
      await page.getByRole('button', { name: '关闭详情面板', exact: true }).click()
      await page.getByRole('button', { name: '返回', exact: true }).click()
    }
    await page.getByRole('button', { name: '返回首页', exact: true }).click()
    await openComposer()
    await homeGoal.fill('问题：每天整理工作资料')
    await page.locator('.ent-sch-home-compose .ent-rs-directory').click()
    await page.getByRole('button', { name: '创建并启用定时任务', exact: true }).click()
    await openCreations()
    await page.getByText('请问每天几点执行？', { exact: true }).waitFor()
    const questionId = await page.evaluate(() => window.testData.creations[1].id)
    await page.getByRole('button', { name: '查看执行记录', exact: true }).click()
    await page.getByRole('button', { name: '返回首页', exact: true }).click()
    await openCreations()
    await creationDetails.getByRole('button', { name: '继续创建', exact: true }).click()
    await homeGoal.waitFor()
    assert.equal(await homeGoal.evaluate(element => element === document.activeElement), true)
    assert.equal(await creationDetails.count(), 0)
    await homeGoal.fill('每天早上九点')
    await page.getByRole('button', { name: '提交补充并继续创建', exact: true }).click()
    await creationDetails.getByText('已创建并启用', { exact: true }).nth(1).waitFor()
    assert.equal(await page.evaluate(() => window.creationCalls.at(-1).requestId), questionId)
    assert.deepEqual(await page.evaluate(() => {
      const { expectedRevision, resumeFromProgress } = window.creationCalls.at(-1)
      return { expectedRevision, resumeFromProgress }
    }), { expectedRevision: 2, resumeFromProgress: 'supplement' })
    assert.equal(await page.evaluate(() => window.testData.definitions.length), 2)
    await openComposer()
    await homeGoal.fill('丢失响应：每天生成一份报告')
    await page.getByRole('button', { name: '选择目录', exact: true }).click()
    await page.getByRole('button', { name: '创建并启用定时任务', exact: true }).click()
    await creationDetails.getByText('发送结果未确认', { exact: true }).waitFor()
    await page.screenshot({ path: resolve(screenshots, `creation-retry-${viewport.width}.png`), fullPage: true })
    await page.getByRole('button', { name: '返回首页', exact: true }).click()
    await openComposer()
    assert.equal(await homeGoal.inputValue(), '丢失响应：每天生成一份报告')
    assert.equal(await creationDetails.count(), 0)
    await openCreations()
    const uncertain = creationDetails.getByRole('article', { name: '待确认的创建请求' })
    await uncertain.getByText('发送结果未确认', { exact: true }).waitFor()
    await uncertain.getByRole('button', { name: '重试同一请求', exact: true }).click()
    await uncertain.waitFor({ state: 'detached' })
    await openComposer()
    await page.waitForFunction(() => document.querySelector('#schedule-home-goal')?.value === '')
    assert.equal(await homeGoal.inputValue(), '')
    assert.deepEqual(await page.evaluate(() => window.creationCalls.at(-1)), await page.evaluate(() => window.creationCalls.at(-2)))
    assert.equal(await page.evaluate(() => window.testData.definitions.length), 3)
    await homeGoal.fill('保持规划：每天整理资料')
    await page.locator('.ent-sch-home-compose .ent-rs-directory').click()
    await page.getByRole('button', { name: '创建并启用定时任务', exact: true }).click()
    await openCreations()
    await creationDetails.getByText('正在生成工作计划', { exact: true }).waitFor()
    await page.screenshot({ path: resolve(screenshots, `creation-planning-${viewport.width}.png`), fullPage: true })
    await page.getByRole('button', { name: '取消创建', exact: true }).click()
    await creationDetails.getByText('已取消创建', { exact: true }).waitFor()
    await page.evaluate(() => window.finishCreation())
    await page.waitForTimeout(100)
    assert.equal(await creationDetails.getByText('已取消创建', { exact: true }).count(), 1)
    assert.equal(await page.evaluate(() => window.testData.definitions.length), 3)
    await openComposer()
    await homeGoal.fill('未送达的前用户私密任务')
    await page.getByRole('button', { name: '创建并启用定时任务', exact: true }).click()
    await openCreations()
    const priorAccountRequest = creationDetails.getByRole('article', { name: '待确认的创建请求' })
    await priorAccountRequest.getByText('发送结果未确认', { exact: true }).waitFor()
    await page.evaluate(() => { window.testData.creations = []; window.testData.definitions = []; window.testData.occurrences = []; window.switchScope('another-user') })
    await priorAccountRequest.waitFor({ state: 'detached' })
    assert.equal(await page.getByText('未送达的前用户私密任务', { exact: true }).count(), 0)
    if (creationNavigationOnly) {
      await page.getByText('暂无创建进度。', { exact: true }).waitFor()
      await page.getByRole('button', { name: '新建任务', exact: true }).click()
      await homeGoal.waitFor()
      assert.equal(await creationDetails.count(), 0)
      assert.deepEqual(errors, [])
      await page.close()
      continue
    }
    await page.evaluate(() => { window.testData.creations = []; window.testData.definitions = []; window.testData.occurrences = []; window.creationCalls = [] })
    await page.reload()
    await openManual()
    const dialog = page.getByRole('dialog', { name: '新建定时任务', exact: true })
    await dialog.waitFor()
    assert.equal(await dialog.getByLabel('工作目标', { exact: true }).inputValue(), '')
    assert.equal(await dialog.getByLabel('任务名称', { exact: true }).evaluate(element => element === element.ownerDocument.activeElement), true)
    await dialog.getByLabel('任务名称', { exact: true }).fill('行业周报')
    await dialog.getByLabel('工作目标', { exact: true }).fill('研究智能行李箱行业并生成报告文件')
    await dialog.getByLabel('执行员工', { exact: true }).selectOption('employee')
    await checkControls(dialog, false)
    await checkControlFocus(dialog, false)
    await page.screenshot({ path: resolve(screenshots, `controls-editor-${viewport.width}.png`), fullPage: true })
    await dialog.getByRole('button', { name: '选择目录', exact: true }).click()
    await page.getByLabel('重复频率').selectOption('hourly')
    await page.getByLabel('每小时的分钟').fill('15')
    await page.getByLabel('预计执行时间').waitFor()
    await page.screenshot({ path: resolve(screenshots, `editor-${viewport.width}.png`), fullPage: true })
    const bounds = await dialog.evaluate(element => ({ width: element.clientWidth, scrollWidth: element.scrollWidth, top: element.getBoundingClientRect().top, bottom: element.getBoundingClientRect().bottom }))
    assert.ok(bounds.scrollWidth <= bounds.width + 1 && bounds.top >= 0 && bounds.bottom <= viewport.height, JSON.stringify(bounds))
    await page.getByLabel('重复频率').selectOption('weekly')
    for (const day of ['周二', '周三', '周四']) await page.getByRole('checkbox', { name: day, exact: true }).uncheck()
    await page.getByLabel('运行时间', { exact: true }).fill('09:30')
    await page.screenshot({ path: resolve(screenshots, `weekly-${viewport.width}.png`), fullPage: true })
    await page.getByLabel('重复频率').selectOption('custom')
    await page.getByRole('dialog', { name: '自定义时间', exact: true }).waitFor()
    await page.keyboard.press('Escape')
    await page.getByRole('dialog', { name: '自定义时间', exact: true }).waitFor({ state: 'detached' })
    assert.equal(await dialog.isVisible(), true)
    await page.getByLabel('重复频率').selectOption('custom')
    await page.getByRole('dialog', { name: '自定义时间', exact: true }).waitFor()
    await page.getByLabel('自定义时间描述').fill('运行时间不明确')
    await page.getByRole('button', { name: '解析时间', exact: true }).click()
    await page.getByText('请明确运行时间', { exact: true }).waitFor()
    await page.getByLabel('自定义时间描述').fill('网络失败')
    await page.getByRole('button', { name: '解析时间', exact: true }).click()
    await page.getByText('时间解析未完成。请检查登录、模型授权和网络后重试，输入内容已保留。', { exact: true }).waitFor()
    await page.getByLabel('自定义时间描述').fill('每个月的第1、15、30号早上九点半')
    await page.getByRole('button', { name: '解析时间', exact: true }).click()
    await page.getByRole('button', { name: '确认时间', exact: true }).waitFor()
    assert.equal(await page.evaluate(() => window.counters.create), 0)
    await page.screenshot({ path: resolve(screenshots, `custom-${viewport.width}.png`), fullPage: true })
    await page.getByRole('button', { name: '确认时间', exact: true }).click()
    await page.getByRole('button', { name: '保存', exact: true }).click()
    await page.getByRole('button', { name: '生成工作计划', exact: true }).click()
    await page.getByLabel('只读工作计划').waitFor()
    assert.equal(await page.getByLabel('只读工作计划').locator('textarea,input,[contenteditable]').count(), 0)
    await page.getByRole('button', { name: '确认计划并启用', exact: true }).click()
    await page.locator('.ent-sch-detail-head').getByText('已启用', { exact: true }).waitFor()
    await page.getByRole('button', { name: '返回首页', exact: true }).click()
    await page.getByRole('region', { name: '已启用的定时任务', exact: true }).waitFor()
    assert.equal(await page.getByRole('region', { name: '未启用的定时任务', exact: true }).count(), 0)
    await page.screenshot({ path: resolve(screenshots, `home-active-${viewport.width}.png`), fullPage: true })
    await page.locator('.ent-sch-nav-task').click()
    await page.getByRole('tab', { name: '任务配置', exact: true }).click()
    await page.getByRole('button', { name: '更多操作', exact: true }).click()
    await page.getByRole('menuitem', { name: '暂停后续调度', exact: true }).click()
    await page.getByRole('button', { name: '返回首页', exact: true }).click()
    await page.getByRole('region', { name: '未启用的定时任务', exact: true }).getByText('已暂停', { exact: true }).waitFor()
    assert.equal(await page.getByRole('region', { name: '已启用的定时任务', exact: true }).count(), 0)
    await page.screenshot({ path: resolve(screenshots, `home-paused-${viewport.width}.png`), fullPage: true })
    await page.locator('.ent-sch-nav-task').click()
    await page.getByRole('tab', { name: '任务配置', exact: true }).click()
    await page.getByRole('button', { name: '编辑任务配置', exact: true }).click()
    await page.getByLabel('任务名称', { exact: true }).fill('新的行业周报')
    await page.getByRole('button', { name: '保存', exact: true }).click()
    await page.getByRole('button', { name: '确认计划并启用', exact: true }).waitFor()
    assert.deepEqual(await page.evaluate(() => ({ count: window.testData.definitions.length, ...window.counters })), { count: 1, create: 1, edit: 1, plan: 1, check: 0, interpret: 3 })
    assert.equal(await page.evaluate(() => window.testData.definitions[0].input.recurrence.expression), '30 9 1,15,30 * *')
    await page.evaluate(() => window.seedRun('failed'))
    await page.getByRole('button', { name: '返回首页', exact: true }).click()
    await page.getByRole('region', { name: '已启用的定时任务', exact: true }).waitFor()
    await page.locator('.ent-sch-nav-task').click()
    const failedDetails = page.getByRole('region', { name: '本次执行详情', exact: true })
    await failedDetails.getByText('执行已中断或结果无法确认，本次未自动重跑。', { exact: true }).waitFor()
    for (const name of ['核查后关闭本次执行', '停止本次执行', '重新检查执行条件']) {
      assert.equal(await failedDetails.getByRole('button', { name, exact: true }).count(), 0)
    }
    assert.equal(await failedDetails.getByRole('button', { name: '立即重试', exact: true }).isEnabled(), true)
    await page.locator('.ent-sch-main-pane').evaluate(element => { element.scrollTop = 0 })
    await page.screenshot({ path: resolve(screenshots, `history-${viewport.width}.png`), fullPage: true })
    const overflows = await page.locator('.ent-scheduled').evaluate(element => {
      const box = element.getBoundingClientRect()
      return { horizontal: element.scrollWidth - element.clientWidth, right: box.right, viewport: innerWidth }
    })
    assert.ok(overflows.horizontal <= 1, JSON.stringify(overflows))
    assert.ok(overflows.right <= viewport.width + 1, JSON.stringify(overflows))
    await page.getByRole('button', { name: '返回首页', exact: true }).click()
    await openManual()
    const automatic = page.getByRole('dialog', { name: '新建定时任务', exact: true })
    await automatic.getByLabel('任务模式', { exact: true }).selectOption('auto')
    await checkControls(automatic, true)
    await modelControl(automatic).click()
    const modelSearch = automatic.getByRole('textbox', { name: '搜索模型', exact: true })
    await modelSearch.fill('alternate')
    assert.equal(await modelSearch.evaluate(element => element === element.ownerDocument.activeElement), true)
    const pickerBounds = await automatic.getByRole('dialog', { name: '选择模型', exact: true }).boundingBox()
    assert.ok(pickerBounds && pickerBounds.x >= 0 && pickerBounds.y >= 0
      && pickerBounds.x + pickerBounds.width <= viewport.width + 1
      && pickerBounds.y + pickerBounds.height <= viewport.height + 1, JSON.stringify(pickerBounds))
    await page.screenshot({ path: resolve(screenshots, `model-picker-${viewport.width}.png`), fullPage: true })
    await page.keyboard.press('ArrowDown')
    await page.keyboard.press('Enter')
    assert.equal(await modelValue(automatic), 'alternate-model')
    await modelControl(automatic).click()
    await page.keyboard.press('Escape')
    assert.equal(await automatic.isVisible(), true)
    assert.equal(await modelControl(automatic).getAttribute('aria-expanded'), 'false')
    await selectModel(automatic, 'alternate-model')
    await automatic.getByLabel('任务名称', { exact: true }).fill('自动编排验证')
    await automatic.getByLabel('工作目标', { exact: true }).fill('完成研究并输出报告文件')
    await automatic.getByRole('button', { name: '选择目录', exact: true }).click()
    await page.screenshot({ path: resolve(screenshots, `editor-auto-${viewport.width}.png`), fullPage: true })
    await automatic.getByRole('button', { name: '保存', exact: true }).click()
    await automatic.waitFor({ state: 'detached' })
    assert.deepEqual(await page.evaluate(() => {
      const input = window.testData.definitions[1].input
      return { mode: input.mode, subscriptionId: input.subscriptionId, modelId: input.modelId, planCount: window.counters.plan }
    }), { mode: 'auto', subscriptionId: 'employee-alt', modelId: 'alternate-model', planCount: 1 })
    await page.evaluate(() => { window.testData.schedulerState = 'error' })
    await page.getByRole('button', { name: '返回首页', exact: true }).click()
    await page.getByRole('button', { name: '恢复调度', exact: true }).click()
    await page.getByRole('button', { name: '恢复调度', exact: true }).waitFor({ state: 'detached' })
    const pendingDrafts = page.getByRole('region', { name: '未启用的定时任务', exact: true })
    await pendingDrafts.getByRole('button', { name: /自动编排验证.*待生成计划/ }).click()
    await page.getByRole('tabpanel', { name: '任务配置', exact: true }).getByRole('button', { name: '编辑任务配置', exact: true }).click()
    const resumedDraft = page.getByRole('dialog', { name: '编辑定时任务', exact: true })
    await resumedDraft.waitFor()
    assert.equal(await resumedDraft.getByLabel('工作目标', { exact: true }).inputValue(), '完成研究并输出报告文件')
    await resumedDraft.getByRole('button', { name: '取消', exact: true }).click()
    await page.getByRole('button', { name: '返回首页', exact: true }).click()
    await page.evaluate(() => {
      const original = window.testData.definitions[0]
      window.testData.definitions = Array.from({ length: 16 }, (_, index) => ({ ...structuredClone(original), id: 'many-' + index, enabled: true, pausedAt: null, nextRunAt: Date.now() + 86400000, input: { ...original.input, name: index === 0 ? 'LongTitleWithoutSpaces'.repeat(7) : '定期行业研究任务 ' + (index + 1) } }))
      window.testData.definitions.push({ ...structuredClone(original), id: 'paused', enabled: false, pausedAt: Date.now(), nextRunAt: null })
    })
    await page.locator('.ent-sch-nav-task').nth(16).waitFor({ state: 'attached' })
    const taskCount = await page.locator('.ent-sch-nav-task').count()
    assert.equal(await page.locator('.ent-sch-home-compose').count(), 1)
    await checkHomeLayout()
    const composerBeforeScroll = await page.locator('.ent-sch-home-compose').boundingBox()
    const beforeScroll = await page.locator('.ent-sch-main-pane').boundingBox()
    await page.getByLabel('定时任务概览', { exact: true }).evaluate(element => { element.scrollTop = element.scrollHeight })
    const afterScroll = await page.locator('.ent-sch-main-pane').boundingBox()
    assert.equal(beforeScroll.y, afterScroll.y)
    assert.ok(afterScroll.y + afterScroll.height <= viewport.height + 1)
    const homeBounds = await page.locator('.ent-sch-home-page').evaluate(element => ({ width: element.clientWidth, scrollWidth: element.scrollWidth, bottom: element.getBoundingClientRect().bottom }))
    assert.ok(homeBounds.scrollWidth <= homeBounds.width + 1 && homeBounds.bottom <= viewport.height + 1, JSON.stringify(homeBounds))
    assert.ok(await page.getByLabel('定时任务概览', { exact: true }).evaluate(element => element.scrollTop > 0))
    await page.getByLabel('定时任务创建区', { exact: true }).evaluate(element => { element.scrollTop = element.scrollHeight })
    const composerAfterScroll = await page.locator('.ent-sch-home-compose').boundingBox()
    assert.deepEqual(composerAfterScroll, composerBeforeScroll)
    await page.getByRole('button', { name: '搜索定时任务', exact: true }).click()
    await page.getByRole('searchbox', { name: '搜索任务名称或内容', exact: true }).fill('LongTitleWithoutSpaces')
    assert.equal(await page.locator('.ent-sch-nav-task').count(), 1)
    await page.locator('.ent-sch-nav-task').click()
    await page.getByRole('tab', { name: '执行记录', exact: true }).waitFor()
    assert.equal(await page.locator('.ent-sch-nav-task[aria-current="page"]').count(), 1)
    assert.ok(await page.locator('.ent-sch-main-pane').evaluate(element => element.scrollWidth <= element.clientWidth + 1), 'Long task title overflows detail pane')
    await page.getByRole('searchbox', { name: '搜索任务名称或内容', exact: true }).fill('不存在的任务名称')
    await page.getByText('没有匹配的任务', { exact: true }).waitFor()
    await page.getByRole('button', { name: '搜索定时任务', exact: true }).click()
    assert.equal(await page.getByRole('searchbox', { name: '搜索任务名称或内容', exact: true }).count(), 0)
    assert.equal(await page.locator('.ent-sch-nav-task').count(), taskCount)
    const paused = page.locator('.ent-sch-nav-fold').filter({ has: page.locator('summary').filter({ hasText: '未启用' }) })
    await paused.locator('summary').click()
    assert.equal(await paused.getByRole('region', { name: '未启用的定时任务', exact: true }).isVisible(), false)
    await paused.locator('summary').click()
    assert.equal(await paused.getByRole('region', { name: '未启用的定时任务', exact: true }).isVisible(), true)
    await page.screenshot({ path: resolve(screenshots, `home-scroll-${viewport.width}.png`), fullPage: true })
    await page.evaluate(() => window.scheduleNavigate({ name: 'scheduled', taskId: 'missing' }))
    await page.getByRole('status').filter({ hasText: '未找到这项任务' }).waitFor()
    await page.getByRole('button', { name: '返回首页', exact: true }).click()
    await page.getByRole('button', { name: '新建任务', exact: true }).last().waitFor()
    assert.deepEqual(errors, [])
    await page.close()
  }
  console.log(executionSelectionOnly ? 'Scheduled composer execution selection passed at all viewport sizes' : resultFollowupOnly ? 'Scheduled result follow-up and task editing passed at all viewport sizes' : permissionTiersOnly ? 'Scheduled permission tiers preserved through save, retiming, planning, and enable at all viewport sizes' : dataRangeOnly ? 'Scheduled data range passed at all viewport sizes' : wechatPreviewOnly ? 'Scheduled WeChat preview passed at all viewport sizes' : groupingOnly ? 'Scheduled grouping and rescheduling passed at all viewport sizes' : creationDeletionOnly ? 'Scheduled creation deletion passed at all viewport sizes' : historyLabelsOnly ? 'Scheduled history and manual retry passed at all viewport sizes' : `Scheduled module UI smoke passed; screenshots: ${screenshots}`)
} finally { await browser?.close(); await new Promise(done => server.close(done)) }
