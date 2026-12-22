import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { compileFunction } from 'node:vm'
import ts from 'typescript'
import { feedbackMessage, responseError, UserFeedbackError } from '../../shared/arrangement-feedback'
import type { FeedbackConfirmation } from '../../shared/feedback-controller'
import { mergeTaskUpdate } from './task-read-cache'
import { runtimeKey } from '../../shared/work-activity'
import { resolveTaskModel } from '../../shared/model-preferences'
import { conversationDocument, defaultConversationRunSettings, CONVERSATION_FULL_FILE_ACCESS_CONFIRMATION } from './run-settings'
import { hasConversationInput } from './conversation-input'
import type { AttachmentView } from '../../shared/attachment-contracts'
import { GENERAL_ASSISTANT_ID } from './general-assistant'
import type { ElectronAPI } from '../../shared/ipc'
import type { ArrangementPermissionPreset, ArrangementPlanSnapshot, TaskReadView } from '../../shared/types'

function mountWorkspace(cancelTask: (id: string, reason: string) => Promise<{ success: boolean; error?: { message: string } }> = async () => ({ success: true }), api: Partial<ElectronAPI> = {}, defaultModelId = '', permission?: { preset: ArrangementPermissionPreset; confirm?: (input: FeedbackConfirmation) => Promise<boolean> }, localStorage?: Pick<Storage, 'getItem' | 'setItem'>) {
  const confirmations: unknown[] = []
  const failures: unknown[] = []
  const notices: Array<{ message: string; tone: string }> = []
  const filename = fileURLToPath(new URL('./useEnterpriseWorkspace.ts', import.meta.url))
  const compiled = ts.transpileModule(readFileSync(filename, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText
  const cells: unknown[] = []
  let cursor = 0
  const hooks = {
    useState(initial: unknown) {
      const index = cursor++
      if (!(index in cells)) cells[index] = typeof initial === 'function' ? initial() : initial
      return [cells[index], (value: unknown) => { cells[index] = typeof value === 'function' ? value(cells[index]) : value }]
    },
    useRef(current: unknown) {
      const index = cursor++
      if (!(index in cells)) cells[index] = { current }
      return cells[index]
    },
    useMemo: (factory: () => unknown) => factory(),
    useCallback: (callback: unknown) => callback,
    useEffect() {},
    useSyncExternalStore: (_subscribe: unknown, getSnapshot: () => unknown) => getSnapshot(),
  }
  const imports = {
    react: hooks,
    './auto-planning-scope': { usePlanningSession: () => ({ subscribe() {}, getRecords: () => [] }) },
    './planning-records': { mergePlanningRecords: (items: unknown) => items },
    './use-arrangement-plans': { useArrangementPlans: () => ({ plans: {}, events: {}, executions: {}, recordEvent() {} }) },
    './use-work-script-jobs': { useWorkScriptJobs: () => [] },
    './use-skill-library': { useSkillLibrary: () => ({ skills: [] }) },
    './skill-load-state': { needsSkillLibrary: () => false },
    './skill-page-state': {
      createSkillPageState: () => ({ query: '', employeeFilterId: '', versionFilter: 'all', sort: 'name', scrollTop: 0, focusId: null, anchorId: null, anchorOffset: 0, notice: '' }),
      enterSkillPage: (state: unknown) => state,
      createSkillLeaveRegistry: () => ({ register: () => () => {}, mayLeave: () => true }),
    },
    './employee-page-state': {
      createEmployeePageState: () => ({ scope: 'mine', search: '', availability: '', view: 'cards', scrollTop: 0, focusId: null }),
      employeeBackgroundRoute: (route: unknown) => route,
      enterEmployeePage: (state: unknown) => state,
      readEmployeeView: () => 'cards',
      saveEmployeeView() {},
    },
    '../../components/feedback/use-operation-feedback': { useOperationFeedback: () => ({ capture: () => ({
      isCurrent: () => true, fail: (error: unknown) => failures.push(error),
      show: (message: string, tone: string) => notices.push({ message, tone }),
    }) }) },
    '../../components/feedback/FeedbackProvider': { useFeedback: () => ({ confirm: async (input: FeedbackConfirmation) => { confirmations.push(input); return permission?.confirm?.(input) ?? false } }) },
    '../../shared/arrangement-feedback': { feedbackMessage, responseError, UserFeedbackError },
    '../../shared/run-response': { RunResponseBuffer: class { get() {} keys() { return [][Symbol.iterator]() } delete() {} clear() {} } },
    './placeholder': { WORK_TEMPLATES: [] },
    './general-assistant': { GENERAL_ASSISTANT_ID, generalAssistant: () => ({ id: GENERAL_ASSISTANT_ID, allowedModels: ['model-a', 'model-b'] }) },
    './run-settings': { conversationDocument, defaultConversationRunSettings, CONVERSATION_FULL_FILE_ACCESS_CONFIRMATION },
    './conversation-input': { hasConversationInput },
    '../../shared/model-preferences': { resolveTaskModel },
    './task-read-cache': { mergeTaskUpdate },
    './work-mapping': { getArrangementDisplayEvents: () => [], buildWorkItem: ({ task }: { task: TaskReadView }) => ({
      id: task.id, workType: task.workType, status: task.status, scheduledOrigin: task.scheduledOrigin,
      scheduledFollowup: task.scheduledFollowup, kind: 'conversation', participants: [], steps: [],
    }) },
    '../../shared/work-activity': { runtimeKey },
  }
  const module = { exports: {} }
  compileFunction(compiled, ['require', 'module', 'exports', 'window'], { filename })(
    (id: string) => Reflect.get(imports, id) ?? {}, module, module.exports, { electronAPI: { cancelTask, getArrangementPlan: async () => ({ success: true, plan: null }), ...api }, localStorage })
  const hook = (module.exports as typeof import('./useEnterpriseWorkspace')).useEnterpriseWorkspace
  const render = () => { cursor = 0; return hook({ userId: 'user', userName: 'User', enterpriseId: 'ent', enterpriseName: 'Enterprise', instances: [], employeeStatuses: [], defaultModelId, defaultConversationPermission: permission?.preset }) }
  return { render, confirmations, failures, notices }
}

test('legacy conversations prompt once on approval, continue without a flag and never send on dismiss', async () => {
  const calls: Parameters<ElectronAPI['continueTask']>[0][] = []
  let plan = { mode: 'conversation', permissions: { preset: 'full-local' } } as ArrangementPlanSnapshot
  let choice: boolean | null = null
  const ui = mountWorkspace(undefined, {
    async getArrangementPlan() { return { success: true, plan } },
    async continueTask(input) {
      calls.push(input)
      if (input.approveConversationFullFileAccess) plan = { ...plan, conversationFullFileAccess: true }
      return { success: true }
    },
  }, '', { preset: 'full-local', async confirm(input) {
    assert.ok(input.checkboxLabel)
    assert.notEqual(input.checkboxRequired, true)
    assert.ok(input.onConfirm)
    return choice === null ? false : (await input.onConfirm('', choice)).success
  } })
  const send = (id: string) => ui.render().sendMessage('chat', 'send file', [], undefined, undefined, id)
  assert.equal(await send('dismissed'), false)
  choice = false
  assert.equal(await send('workspace-only'), true)
  choice = true
  assert.equal(await send('allowed'), true)
  choice = null
  assert.equal(await send('next'), true)
  assert.deepEqual(calls.map(call => [call.messageId, call.approveConversationFullFileAccess]), [['workspace-only', undefined], ['allowed', true], ['next', undefined]])
  assert.equal(ui.confirmations.length, 3)
})

test('desktop messages reuse a current WeChat grant without saving desktop consent', async () => {
  const plan = { mode: 'conversation', permissions: { preset: 'full-local' } } as ArrangementPlanSnapshot
  const calls: Parameters<ElectronAPI['continueTask']>[0][] = []
  let bound = true
  const ui = mountWorkspace(undefined, {
    async getArrangementPlan() { return { success: true, plan, wechatFullFileAccess: bound ? true : undefined } },
    async continueTask(input) { calls.push(input); return { success: true } },
  }, '', { preset: 'workspace-edit', async confirm() { return false } })
  const send = (id: string) => ui.render().sendMessage('chat', '发送消息', [], undefined, undefined, id)
  assert.equal(await send('first'), true)
  assert.deepEqual(ui.confirmations, [])
  assert.equal(calls[0]?.approveConversationFullFileAccess, undefined)
  bound = false
  assert.equal(await send('after-disconnect'), false)
  assert.equal(ui.confirmations.length, 1)
  assert.equal(calls.length, 1)
})

test('authenticated workspace starts on the personal home and navigation can return to it', () => {
  const { render } = mountWorkspace()
  assert.equal(render().route.name, 'home')
  render().navigate({ name: 'organization' })
  assert.equal(render().route.name, 'organization')
  render().goBack()
  assert.equal(render().route.name, 'home')
})

test('saving a reusable workflow reports success through its return value and still reports storage failure', () => {
  const entries = new Map<string, string>()
  let rejectWrites = false
  const ui = mountWorkspace(undefined, {}, '', undefined, {
    getItem: key => entries.get(key) ?? null,
    setItem: (key, value) => {
      if (rejectWrites) throw new Error('Storage unavailable')
      entries.set(key, value)
    },
  })
  const flow = { name: 'Weekly report', goal: 'Summarize results', confirmedInputs: [], steps: [{
    id: 'step', employeeId: 'employee', title: 'Summarize', input: '', output: 'Report', dependsOn: [], needsConfirm: false, skillIds: [], x: 0, y: 0,
  }] }
  assert.equal(ui.render().saveFlow(flow), true)
  assert.deepEqual(ui.render().savedFlows.map(item => item.name), [flow.name])
  const persisted = entries.get('sep.savedFlows.ent')
  assert.ok(persisted?.includes(flow.name))
  assert.equal(ui.notices.length, 0)

  rejectWrites = true
  assert.equal(ui.render().saveFlow({ ...flow, name: 'Another report' }), false)
  assert.equal(entries.get('sep.savedFlows.ent'), persisted)
  assert.equal(ui.notices.length, 1)
  assert.match(ui.notices[0]!.message, /常用工作未能保存到本机/)
})

test('stopping work cancels immediately without confirmation and tracks pending state', async () => {
  const calls: Array<[string, string]> = []
  let finish!: (result: { success: boolean }) => void
  const ui = mountWorkspace((id, reason) => {
    calls.push([id, reason])
    return new Promise(resolve => { finish = resolve })
  })
  const pending = ui.render().stopWork('task', '  stop now  ')
  assert.deepEqual(calls, [['task', 'stop now']])
  assert.equal(ui.render().busy, true)
  assert.deepEqual(ui.confirmations, [])
  finish({ success: true })
  assert.equal(await pending, true)
  assert.equal(ui.render().busy, false)
})

test('stopping work reports IPC failure without a confirmation and uses a default reason', async () => {
  let seenReason = ''
  const ui = mountWorkspace(async (_id, reason) => {
    seenReason = reason
    return { success: false, error: { message: 'Cancellation failed' } }
  })
  assert.equal(await ui.render().stopWork('task', '  '), false)
  assert.equal(seenReason, '用户终止了这项工作')
  assert.deepEqual(ui.confirmations, [])
  assert.equal(ui.failures.length, 1)
  assert.equal(ui.render().busy, false)
})

test('first submission enters the created conversation without a redundant renderer preflight or waiting for execution', async () => {
  const ui = mountWorkspace(undefined, {
    async createArrangementDraft(document) {
      assert.equal(document.conversation?.kind, 'general')
      if (document.conversation?.kind === 'general') assert.equal(document.conversation.modelId, 'model-b')
      return { success: true, draft: { id: 'draft', revision: 1 } } as Awaited<ReturnType<ElectronAPI['createArrangementDraft']>>
    },
    async preflightArrangementDraft() { assert.fail('confirmation already validates the draft') },
    async confirmAndStartArrangement() {
      return { success: true, task: { id: 'new-task', ownerId: 'user', ownerEnterpriseId: 'ent', status: 'pending', activeRunId: null, workType: { state: 'resolved', kind: 'conversation' } },
        execution: { id: 'new-task', status: 'queued' } } as Awaited<ReturnType<ElectronAPI['confirmAndStartArrangement']>>
    },
  }, 'model-b')
  assert.equal(await ui.render().startConversation(GENERAL_ASSISTANT_ID, '分析电商市场'), true)
  assert.equal(ui.render().route.name, 'work')
  assert.equal(ui.render().works[0]?.id, 'new-task')
  assert.equal(ui.render().busy, false)
  assert.deepEqual(ui.failures, [])
})

test('starting a scheduled follow-up adds the linked conversation and keeps the source work open', async () => {
  const source = { taskId: 'scheduled-work', definitionId: 'schedule', occurrenceId: 'run' }
  const ui = mountWorkspace(undefined, {
    async createArrangementDraft(document) {
      assert.equal(document.goal, '为日报增加同比分析')
      assert.equal(document.permissions.preset, 'workspace-edit')
      return { success: true, draft: { id: 'draft', revision: 1 } } as Awaited<ReturnType<ElectronAPI['createArrangementDraft']>>
    },
    async confirmAndStartArrangement(input) {
      assert.equal(input.scheduledSourceTaskId, source.taskId)
      return { success: true, task: { id: 'followup', ownerId: 'user', ownerEnterpriseId: 'ent', status: 'pending', activeRunId: null,
        workType: { state: 'resolved', kind: 'conversation' }, scheduledFollowup: source },
      execution: { id: 'followup', status: 'queued' } } as Awaited<ReturnType<ElectronAPI['confirmAndStartArrangement']>>
    },
  }, 'model-b')
  const route = { name: 'work', workId: source.taskId } as const
  ui.render().navigate(route)

  assert.equal(await ui.render().startConversation(GENERAL_ASSISTANT_ID, '为日报增加同比分析', {
    scheduledSourceTaskId: source.taskId, permissions: defaultConversationRunSettings('workspace-edit').permissions,
  }), true)
  assert.deepEqual(ui.render().route, route)
  assert.deepEqual(ui.render().works.find(work => work.id === 'followup')?.scheduledFollowup, source)
})

test('re-executing completed scheduled work submits only after confirmation', async () => {
  const origin = { definitionId: 'schedule', occurrenceId: 'original-run' }
  const submitted: string[] = []
  const ui = mountWorkspace(undefined, {
    async createArrangementDraft() {
      return { success: true, draft: { id: 'draft', revision: 1 } } as Awaited<ReturnType<ElectronAPI['createArrangementDraft']>>
    },
    async confirmAndStartArrangement() {
      return { success: true, task: { id: 'work', ownerId: 'user', ownerEnterpriseId: 'ent', status: 'completed', activeRunId: null,
        workType: { state: 'resolved', kind: 'arrangement' }, scheduledOrigin: origin }, execution: { id: 'work', status: 'queued' } } as Awaited<ReturnType<ElectronAPI['confirmAndStartArrangement']>>
    },
    async rerunTask({ taskId }) {
      submitted.push(taskId)
      return { success: true, scheduledRetry: { definitionId: origin.definitionId, runId: 'new-run' } }
    },
  }, 'model-b', { preset: 'read-only', async confirm() {
    assert.deepEqual(submitted, [])
    if (ui.confirmations.length === 1) return false
    const current = ui.confirmations.at(-1) as { onConfirm: () => Promise<{ success: boolean }> }
    return (await current.onConfirm()).success
  } })
  assert.equal(await ui.render().startConversation(GENERAL_ASSISTANT_ID, '生成报告'), true)
  await ui.render().rerunWork('work')
  assert.deepEqual(submitted, [])
  assert.equal(ui.render().route.name, 'work')
  await ui.render().rerunWork('work')
  assert.deepEqual(submitted, ['work'])
  assert.deepEqual(ui.render().route, { name: 'scheduled', taskId: origin.definitionId, runId: 'new-run', view: 'history' })
})

test('scheduled rerun confirmation preserves mapped business errors and sanitizes rejected IPC errors', async () => {
  const origin = { definitionId: 'schedule', occurrenceId: 'original-run' }
  const confirmationResults: unknown[] = []
  const ui = mountWorkspace(undefined, {
    async createArrangementDraft() {
      return { success: true, draft: { id: 'draft', revision: 1 } } as Awaited<ReturnType<ElectronAPI['createArrangementDraft']>>
    },
    async confirmAndStartArrangement() {
      return { success: true, task: { id: 'work', ownerId: 'user', ownerEnterpriseId: 'ent', status: 'completed', activeRunId: null,
        workType: { state: 'resolved', kind: 'arrangement' }, scheduledOrigin: origin }, execution: { id: 'work', status: 'queued' } } as Awaited<ReturnType<ElectronAPI['confirmAndStartArrangement']>>
    },
    async rerunTask() {
      return { success: false, error: { code: 'INVALID_STATE', message: '定时任务的执行配置已变化，无法按这条历史记录重新执行。' } }
    },
  }, 'model-b', { preset: 'read-only', async confirm(input) {
    if (input.message.startsWith('确认重新执行这项定时工作？')) {
      const result = await input.onConfirm!('', false)
      confirmationResults.push(result)
      return result.success
    }
    return false
  } })

  assert.equal(await ui.render().startConversation(GENERAL_ASSISTANT_ID, '生成报告'), true)
  await ui.render().rerunWork('work')
  assert.equal(JSON.stringify(confirmationResults), JSON.stringify([{ success: false, message: '定时任务的执行配置已变化，无法按这条历史记录重新执行。' }]))

  const rejected = mountWorkspace(undefined, {
    async createArrangementDraft() {
      return { success: true, draft: { id: 'draft', revision: 1 } } as Awaited<ReturnType<ElectronAPI['createArrangementDraft']>>
    },
    async confirmAndStartArrangement() {
      return { success: true, task: { id: 'work', ownerId: 'user', ownerEnterpriseId: 'ent', status: 'completed', activeRunId: null,
        workType: { state: 'resolved', kind: 'arrangement' }, scheduledOrigin: origin }, execution: { id: 'work', status: 'queued' } } as Awaited<ReturnType<ElectronAPI['confirmAndStartArrangement']>>
    },
    async rerunTask() { throw new Error('private IPC details') },
  }, 'model-b', { preset: 'read-only', async confirm(input) {
    if (input.message.startsWith('确认重新执行这项定时工作？')) {
      const result = await input.onConfirm!('', false)
      confirmationResults.push(result)
      return result.success
    }
    return false
  } })
  assert.equal(await rejected.render().startConversation(GENERAL_ASSISTANT_ID, '生成报告'), true)
  await rejected.render().rerunWork('work')
  assert.deepEqual(confirmationResults.at(-1), { success: false, message: '未能确认重试结果，请先查看工作记录和原任务状态，避免重复执行。' })
  assert.doesNotMatch((confirmationResults.at(-1) as { message?: string } | undefined)?.message ?? '', /private IPC details/)
})

test('new conversation default is applied unless the draft explicitly overrides it', async () => {
  const presets: string[] = []
  const ui = mountWorkspace(undefined, {
    async createArrangementDraft(document) {
      presets.push(document.permissions.preset)
      return { success: true, draft: { id: 'draft', revision: 1 } } as Awaited<ReturnType<ElectronAPI['createArrangementDraft']>>
    },
    async confirmAndStartArrangement(input) {
      assert.equal(input.approveConversationFullFileAccess, undefined)
      return { success: true, execution: { id: 'work', status: 'queued' } }
    },
  }, '', { preset: 'read-only' })
  assert.equal(await ui.render().startConversation(GENERAL_ASSISTANT_ID, '使用默认档位'), true)
  assert.equal(await ui.render().startConversation(GENERAL_ASSISTANT_ID, '更改本次档位', { permissions: defaultConversationRunSettings('workspace-edit').permissions }), true)
  assert.deepEqual(presets, ['read-only', 'workspace-edit'])
  assert.deepEqual(ui.confirmations, [])
})

test('a confirmed full access default grants each new conversation without a second confirmation', async () => {
  const presets: ArrangementPermissionPreset[] = []
  const grants: Array<true | undefined> = []
  let plan: ArrangementPlanSnapshot | null = null
  const ui = mountWorkspace(undefined, {
    async createArrangementDraft(document) {
      presets.push(document.permissions.preset)
      plan = { mode: 'conversation', permissions: document.permissions } as ArrangementPlanSnapshot
      return { success: true, draft: { id: 'draft', revision: 1 } } as Awaited<ReturnType<ElectronAPI['createArrangementDraft']>>
    },
    async confirmAndStartArrangement(input) {
      grants.push(input.approveConversationFullFileAccess)
      assert.ok(plan)
      if (input.approveConversationFullFileAccess) plan = { ...plan, conversationFullFileAccess: true }
      return { success: true, execution: { id: 'work', status: 'queued' } }
    },
    async getArrangementPlan() { return { success: true, plan } },
    async continueTask(input) {
      assert.equal(input.approveConversationFullFileAccess, undefined)
      return { success: true }
    },
  }, '', { preset: 'full-local' })

  assert.equal(await ui.render().startConversation(GENERAL_ASSISTANT_ID, '首页使用默认档位'), true)
  assert.equal(await ui.render().startConversation(GENERAL_ASSISTANT_ID, '对话使用默认档位', { permissions: defaultConversationRunSettings('full-local').permissions }), true)
  assert.equal(await ui.render().sendMessage('work', '继续读取文件', [], undefined, undefined, 'follow-up'), true)
  assert.equal(await ui.render().startConversation(GENERAL_ASSISTANT_ID, '本次仅查看', { permissions: defaultConversationRunSettings('read-only').permissions }), true)
  assert.deepEqual(presets, ['full-local', 'full-local', 'read-only'])
  assert.deepEqual(grants, [true, true, undefined])
  assert.deepEqual(ui.confirmations, [])
})

test('overriding a lower default with full access needs confirmation and cannot be double submitted', async () => {
  let answer!: (accepted: boolean) => void
  let created = 0
  const grants: Array<true | undefined> = []
  const ui = mountWorkspace(undefined, {
    async createArrangementDraft(document) {
      assert.equal(document.permissions.preset, 'full-local')
      created++
      return { success: true, draft: { id: 'draft', revision: 1 } } as Awaited<ReturnType<ElectronAPI['createArrangementDraft']>>
    },
    async confirmAndStartArrangement(input) {
      grants.push(input.approveConversationFullFileAccess)
      return { success: true, execution: { id: 'work', status: 'queued' } }
    },
  }, '', { preset: 'workspace-edit', confirm: () => new Promise(resolve => { answer = resolve }) })
  const options = { permissions: defaultConversationRunSettings('full-local').permissions }

  const first = ui.render().startConversation(GENERAL_ASSISTANT_ID, '第一个会话', options)
  assert.equal(created, 0)
  assert.equal(await ui.render().startConversation(GENERAL_ASSISTANT_ID, '重复点击', options), false)
  assert.deepEqual(ui.confirmations, [{ ...CONVERSATION_FULL_FILE_ACCESS_CONFIRMATION, key: 'new-conversation-full-file-access' }])
  answer(true)
  assert.equal(await first, true)
  assert.deepEqual(grants, [true])

  const second = ui.render().startConversation(GENERAL_ASSISTANT_ID, '第二个会话', options)
  assert.equal(ui.confirmations.length, 2)
  assert.equal(created, 1)
  answer(false)
  assert.equal(await second, false)
  assert.equal(created, 1)
  assert.deepEqual(grants, [true])
  assert.deepEqual(ui.failures, [])
  assert.equal(ui.render().busy, false)
})

const attachmentRef = { attachmentId: 'file-a', sha256: 'a'.repeat(64) }

test('starts a conversation with an attachment and no typed text', async () => {
  const candidates = [{ attachment: attachmentRef, mustUse: true }]
  const actions: string[] = []
  const ui = mountWorkspace(undefined, {
    async createArrangementDraft(document) {
      actions.push('create')
      assert.equal(document.title, '附件消息')
      assert.equal(document.goal, '')
      assert.deepEqual(document.attachmentCandidates, candidates)
      assert.equal(document.attachmentSessionId, 'session-a')
      return { success: true, draft: { ...document, id: 'draft-a', revision: 1 } } as Awaited<ReturnType<ElectronAPI['createArrangementDraft']>>
    },
    async updateArrangementInputs(input) {
      actions.push('attach')
      assert.deepEqual(input, { draftId: 'draft-a', expectedRevision: 1, inputs: { attachmentCandidates: candidates, attachmentSessionId: 'session-a' } })
      return { success: true, draft: { id: 'draft-a', revision: 2 } } as Awaited<ReturnType<ElectronAPI['updateArrangementInputs']>>
    },
    async confirmAndStartArrangement(input) {
      actions.push('start')
      assert.equal(input.expectedRevision, 2)
      return { success: true, execution: { id: 'work-a', status: 'queued' } }
    },
  })
  const { startConversation } = ui.render()
  assert.equal(await startConversation(GENERAL_ASSISTANT_ID, '  ', { attachmentSessionId: 'session-a', attachmentRefs: [] }), false)
  assert.equal(await startConversation(GENERAL_ASSISTANT_ID, '分析附件', { attachmentRefs: [attachmentRef] }), false)
  assert.deepEqual(actions, [])
  assert.equal(await startConversation(GENERAL_ASSISTANT_ID, '  ', { attachmentSessionId: 'session-a', attachmentRefs: [attachmentRef] }), true)
  assert.deepEqual(actions, ['create', 'attach', 'start'])
})

test('sends attachment-only and mixed messages through the same continuation path', async () => {
  const attachment: AttachmentView = { ...attachmentRef, displayName: 'clip.mp4', mediaType: 'video/mp4', byteLength: 16,
    importSource: 'picker', extractionStatus: 'not-required', warnings: [] }
  const requests: Parameters<ElectronAPI['continueTask']>[0][] = []
  const ui = mountWorkspace(undefined, { async continueTask(input) { requests.push(input); return { success: true, queued: true } } })
  const { sendMessage } = ui.render()
  assert.equal(await sendMessage('work-a', '  ', [], 'session-a'), false)
  assert.equal(await sendMessage('work-a', '  ', [attachment]), false)
  assert.deepEqual(requests, [])
  assert.equal(await sendMessage('work-a', '  ', [attachment], 'session-a', undefined, 'message-a'), true)
  assert.equal(await sendMessage('work-a', '  门店素材  ', [attachment], 'session-a', undefined, 'message-b'), true)
  assert.deepEqual(requests, [
    { taskId: 'work-a', messageId: 'message-a', prompt: '', knowledge: undefined, attachmentSessionId: 'session-a', attachmentRefs: [attachmentRef] },
    { taskId: 'work-a', messageId: 'message-b', prompt: '门店素材', knowledge: undefined, attachmentSessionId: 'session-a', attachmentRefs: [attachmentRef] },
  ])
})

for (const first of ['employee', 'model'] as const) {
  test(`conversation configuration serializes ${first} changes and blocks sending until both settle`, async () => {
    const actions: string[] = []
    let finishEmployee!: (result: { success: boolean }) => void
    let finishModel!: (result: { success: boolean }) => void
    const ui = mountWorkspace(undefined, {
      switchConversationEmployee: ({ taskId }) => new Promise(resolve => { actions.push(`employee:${taskId}`); finishEmployee = resolve }),
      switchConversationModel: ({ taskId }) => new Promise(resolve => { actions.push(`model:${taskId}`); finishModel = resolve }),
      async continueTask({ taskId }) { actions.push(`send:${taskId}`); return { success: true } },
    })
    const workspace = ui.render()
    const changeEmployee = () => workspace.switchEmployee('work-a', GENERAL_ASSISTANT_ID)
    const changeModel = () => workspace.switchModel('work-a', 'model-b')
    const initial = first === 'employee' ? changeEmployee() : changeModel()
    const pending = ui.render()
    assert.equal(pending.busy, false)
    assert.equal(pending.pendingEmployeeId('work-a'), first === 'employee' ? GENERAL_ASSISTANT_ID : undefined)
    assert.equal(pending.isSwitchingModel('work-a'), first === 'model')
    assert.equal(pending.pendingEmployeeId('work-b'), undefined)
    assert.equal(pending.isSwitchingModel('work-b'), false)
    await (first === 'employee' ? changeEmployee() : changeModel())
    const next = first === 'employee' ? changeModel() : changeEmployee()
    assert.equal(ui.render().pendingEmployeeId('work-a'), GENERAL_ASSISTANT_ID)
    assert.equal(ui.render().isSwitchingModel('work-a'), true)
    assert.equal(await workspace.sendMessage('work-a', '等待切换'), false)
    assert.equal(await workspace.sendMessage('work-b', '另一段对话'), true)
    assert.deepEqual(actions, [`${first}:work-a`, 'send:work-b'])
    const second = first === 'employee' ? 'model' : 'employee'
    ;(first === 'employee' ? finishEmployee : finishModel)({ success: true })
    await initial
    await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual(actions, [`${first}:work-a`, 'send:work-b', `${second}:work-a`])
    assert.equal(ui.render().pendingEmployeeId('work-a'), second === 'employee' ? GENERAL_ASSISTANT_ID : undefined)
    assert.equal(ui.render().isSwitchingModel('work-a'), second === 'model')
    assert.equal(await workspace.sendMessage('work-a', '仍在切换'), false)
    ;(second === 'employee' ? finishEmployee : finishModel)({ success: true })
    await next
    const settled = ui.render()
    assert.equal(settled.pendingEmployeeId('work-a'), undefined)
    assert.equal(settled.isSwitchingModel('work-a'), false)
    assert.equal(await settled.sendMessage('work-a', '切换完成'), true)
    assert.deepEqual(actions, [`${first}:work-a`, 'send:work-b', `${second}:work-a`, 'send:work-a'])
  })
}

test('a model queued for a replacement employee is not applied to the old employee after a failed handoff', async () => {
  let finishEmployee!: (result: { success: boolean }) => void
  let modelChanges = 0
  const ui = mountWorkspace(undefined, {
    switchConversationEmployee: () => new Promise(resolve => { finishEmployee = resolve }),
    async switchConversationModel() { modelChanges++; return { success: true } },
  })
  const workspace = ui.render()
  const employee = workspace.switchEmployee('work-a', GENERAL_ASSISTANT_ID)
  const model = workspace.switchModel('work-a', 'model-b')
  await new Promise(resolve => setImmediate(resolve))
  finishEmployee({ success: false })
  await Promise.all([employee, model])
  assert.equal(modelChanges, 0)
  assert.equal(ui.failures.length, 1)
  assert.equal(ui.render().pendingEmployeeId('work-a'), undefined)
  assert.equal(ui.render().isSwitchingModel('work-a'), false)
})

test('accepts a persisted queued message without a success popup and still reports overflow', async () => {
  let finish!: (value: Awaited<ReturnType<ElectronAPI['continueTask']>>) => void
  const ui = mountWorkspace(undefined, { continueTask: () => new Promise(resolve => { finish = resolve }) })
  const pending = ui.render().sendMessage('task', '追加信息', [], undefined, undefined, 'message')
  assert.deepEqual(ui.notices, [])
  await Promise.resolve()
  finish({ success: true, queued: true })
  assert.equal(await pending, true)
  assert.deepEqual(ui.notices, [])

  const rejected = mountWorkspace(undefined, { async continueTask() { return { success: false, error: { code: 'CONVERSATION_QUEUE_FULL', message: '任务队列已经满了' } } } })
  assert.equal(await rejected.render().sendMessage('task', '追加信息'), false)
  assert.deepEqual(rejected.notices, [])
  assert.equal(rejected.failures.length, 1)
})

test('an idle additional message succeeds without a queued notice', async () => {
  const ui = mountWorkspace(undefined, { async continueTask() { return { success: true, queued: false } } })
  assert.equal(await ui.render().sendMessage('task', '立即执行'), true)
  assert.deepEqual(ui.notices, [])
  assert.deepEqual(ui.failures, [])
})
