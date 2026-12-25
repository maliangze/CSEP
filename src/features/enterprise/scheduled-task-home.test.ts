import { test } from 'node:test'
import { registerHooks } from 'node:module'
import * as assert from 'node:assert/strict'
import * as React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { authorizedScheduledModels, automaticPlanningSelection, emptyScheduledTaskDraft, SCHEDULE_EXAMPLES } from './scheduled-task-home'
import { defaultScheduledPermissions } from '../../shared/scheduled-tasks'

const employees = [
  { id: 'first', assignedToMe: true, availability: 'ready' as const, allowedModels: ['model-a', 'shared'] },
  { id: 'second', assignedToMe: true, availability: 'ready' as const, allowedModels: ['model-b', 'shared'] },
]

test('homepage models are a deduplicated union of currently authorized employees', () => {
  assert.deepEqual(authorizedScheduledModels([...employees, { ...employees[0], assignedToMe: false, allowedModels: ['private'] }, { ...employees[0], availability: 'needs-auth', allowedModels: ['expired'] }]), ['model-a', 'shared', 'model-b'])
})

test('automatic planning selects an authorized employee and model without a visible employee choice', () => {
  assert.deepEqual(automaticPlanningSelection(employees, '', ''), { subscriptionId: 'first', modelId: 'model-a' })
  assert.deepEqual(automaticPlanningSelection(employees, 'model-b', 'first'), { subscriptionId: 'second', modelId: 'model-b' })
  assert.deepEqual(automaticPlanningSelection(employees, 'shared', 'second'), { subscriptionId: 'second', modelId: 'shared' })
  assert.deepEqual(automaticPlanningSelection(employees, 'retired-model', 'second'), { subscriptionId: 'second', modelId: 'model-b' })
})

test('automatic planning never selects unavailable, unauthorized or model-less employees', () => {
  const blocked = [
    { ...employees[0], assignedToMe: false },
    { ...employees[0], availability: 'needs-auth' as const },
    { ...employees[0], availability: 'unavailable' as const },
    { ...employees[0], allowedModels: [] },
  ]
  assert.deepEqual(automaticPlanningSelection(blocked, 'model-a', 'first'), { subscriptionId: '', modelId: '' })
  assert.deepEqual(automaticPlanningSelection([...blocked, employees[1]], 'model-a', 'first'), { subscriptionId: 'second', modelId: 'model-b' })
  assert.deepEqual(automaticPlanningSelection([], '', ''), { subscriptionId: '', modelId: '' })
})

test('scheduled automatic mode prefers a saved default and finds an employee authorized to use it', () => {
  assert.deepEqual(automaticPlanningSelection(employees, '', 'first', 'model-b'), { subscriptionId: 'second', modelId: 'model-b' })
  assert.deepEqual(automaticPlanningSelection(employees, '', 'second', 'shared'), { subscriptionId: 'second', modelId: 'shared' })
  assert.deepEqual(automaticPlanningSelection(employees, 'model-a', 'second', 'model-b'), { subscriptionId: 'first', modelId: 'model-a' })
  assert.deepEqual(automaticPlanningSelection(employees, 'revoked', 'first', 'model-b'), { subscriptionId: 'second', modelId: 'model-b' })
  assert.deepEqual(automaticPlanningSelection(employees, '', 'second', 'revoked'), { subscriptionId: 'second', modelId: 'model-b' })
})

test('home drafts default to full file access without a guessed employee or shared mutable settings', () => {
  const first = emptyScheduledTaskDraft(), second = emptyScheduledTaskDraft()
  assert.deepEqual(first, { goal: '', mode: 'general', subscriptionId: '', settings: { workDir: '', modelId: '', permissions: { preset: 'full-local', approvalMode: 'auto-approve', unattendedFileAccess: true }, knowledge: { mode: 'none', knowledgeBaseIds: [] } } })
  first.settings.permissions.approvalMode = 'confirm-each'
  assert.equal(second.settings.permissions.approvalMode, 'auto-approve')
})

test('new editor defaults to the general assistant, hides the picker for orchestration, and preserves old local actions', async () => {
  const hooks = registerHooks({ load: (url, context, nextLoad) => url.endsWith('.css')
    ? { format: 'module', source: 'export {}', shortCircuit: true } : nextLoad(url, context) })
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'React')
  Object.defineProperty(globalThis, 'React', { configurable: true, value: React })
  try {
    const { ScheduledTaskEditorForm } = await import('../../components/enterprise/scheduled/ScheduledTaskEditor')
    type EditorProps = React.ComponentProps<typeof ScheduledTaskEditorForm>
    const props = { workspace: { myEmployees: [] } as unknown as EditorProps['workspace'], model: { taskCommands: new Map() } as unknown as EditorProps['model'], requestId: 'new-task', onClose() {} }
    const scheduledAt = Date.now() + 3600000
    const fresh = renderToStaticMarkup(React.createElement(ScheduledTaskEditorForm, { ...props }))
    assert.doesNotMatch(fresh, /允许投递到绑定微信|scheduled-wechat-delivery/)
    const modes = fresh.match(/<select aria-label="任务模式">(.*?)<\/select>/)?.[1]
    assert.ok(modes)
    assert.deepEqual([...modes.matchAll(/<option value="([^"]+)"[^>]*>/g)].map(match => match[1]), ['employee', 'auto'])
    assert.match(fresh, /title="通用助手" aria-label="执行伙伴"/)
    assert.match(fresh, /<option value="full-local" selected="">完全访问<\/option>/)
    assert.doesNotMatch(fresh, /scheduled-filename-mode/)
    const auto = renderToStaticMarkup(React.createElement(ScheduledTaskEditorForm, { ...props, initialDraft: { ...emptyScheduledTaskDraft(), mode: 'auto' } }))
    assert.doesNotMatch(auto, /aria-label="执行伙伴"/)
    const existing = renderToStaticMarkup(React.createElement(ScheduledTaskEditorForm, { ...props, definition: {
      id: 'existing', revision: 1, enabled: false, deleted: false, plan: null, planInputKey: null, nextRunAt: null, createdAt: 1, updatedAt: 1,
      input: { mode: 'empty-text', name: 'Existing task', goal: 'Create an empty file', workDir: 'C:/work', scheduledAt, timezone: 'UTC', wechatDelivery: true,
        emptyText: { naming: 'fixed', filename: 'existing.txt' }, permissions: { preset: 'workspace-edit', approvalMode: 'confirm-each' } },
    } }))
    assert.doesNotMatch(existing, /value="empty-text"|scheduled-filename-mode/)
    assert.doesNotMatch(existing, /允许投递到绑定微信|scheduled-wechat-delivery/)
    assert.match(existing, /title="通用助手" aria-label="执行伙伴"/)
    assert.match(existing, /id="scheduled-goal"[^>]*>[^<]*existing\.txt/)
    assert.match(existing, /空白文本本地动作已停用/)
    assert.match(existing, /<option value="workspace-edit" selected="">工作区内修改<\/option>/)
    const generalInput = { mode: 'general', name: 'Report', goal: 'Create a report', workDir: 'C:/work', scheduledAt, timezone: 'Asia/Shanghai', modelId: 'model-a', permissions: { preset: 'workspace-edit', approvalMode: 'confirm-each' } } as const
    const generalDefinition = { id: 'general', revision: 1, enabled: false, deleted: false, plan: null, planInputKey: null, nextRunAt: null, createdAt: 1, updatedAt: 1 }
    const wechat = renderToStaticMarkup(React.createElement(ScheduledTaskEditorForm, { ...props, definition: {
      ...generalDefinition, input: { ...generalInput, workspaceIdentity: '1:2:3' },
    } }))
    assert.match(wechat, /<option value="workspace-edit" selected="">工作区内修改<\/option>/)
    assert.doesNotMatch(fresh, /数据日期设置|id="scheduled-range-kind"/)
    const withRange = renderToStaticMarkup(React.createElement(ScheduledTaskEditorForm, { ...props, definition: {
      ...generalDefinition, input: { ...generalInput, dataRange: { kind: 'calendar', unit: 'week', offset: -2, basis: 'started' } },
    } }))
    assert.match(withRange, /本轮开始准备往前第 2 个自然周/)
    assert.match(withRange, /修改数据日期/)
    assert.doesNotMatch(withRange, /id="scheduled-range-kind"/)
    const legacyGoal = renderToStaticMarkup(React.createElement(ScheduledTaskEditorForm, { ...props, definition: {
      ...generalDefinition, input: { ...generalInput, goal: '调研昨天的开奖数据' },
    } }))
    assert.doesNotMatch(legacyGoal, /数据日期设置|id="scheduled-range-kind"/)
    for (const binding of ['workspaceIdentity', 'localWorkspaceIdentity'] as const) {
      const renderWechat = (permissions: typeof generalInput.permissions | typeof defaultScheduledPermissions) =>
        renderToStaticMarkup(React.createElement(ScheduledTaskEditorForm, { ...props, definition: {
          ...generalDefinition, input: { ...generalInput, [binding]: '1:2:3', permissions },
        } }))
      assert.match(renderWechat(generalInput.permissions), /<option value="workspace-edit" selected="">工作区内修改<\/option>/)
      assert.match(renderWechat(defaultScheduledPermissions), /<option value="full-local" selected="">完全访问<\/option>/)
    }
    const renderSchedule = (expression: string) => renderToStaticMarkup(React.createElement(ScheduledTaskEditorForm, { ...props, definition: {
      ...generalDefinition, input: { ...generalInput, recurrence: { frequency: 'cron', interval: 1, preset: 'custom', expression, description: expression } },
    } }))
    const daily = renderSchedule('00 16 * * *')
    assert.match(daily, /<option value="daily" selected="">每天<\/option>/)
    assert.match(daily, /<input[^>]+id="schedule-clock"[^>]+type="time"[^>]+value="16:00"/)
    const legacy = renderSchedule('0 9,16 * * *')
    assert.match(legacy, /<option value="custom" selected="">保留原有规则<\/option>/)
    for (const markup of [daily, legacy]) assert.doesNotMatch(markup, /schedule-cron|>Cron<|00 16 \*|0 9,16 \*/)
  } finally {
    hooks.deregister()
    if (previous) Object.defineProperty(globalThis, 'React', previous)
    else Reflect.deleteProperty(globalThis, 'React')
  }
})

test('examples provide editable goals with a schedule and file deliverables, not execution configuration', () => {
  assert.equal(new Set(SCHEDULE_EXAMPLES.map(item => item.id)).size, SCHEDULE_EXAMPLES.length)
  for (const example of SCHEDULE_EXAMPLES) {
    assert.ok(example.title && example.description)
    assert.match(example.prompt, /每/)
    assert.match(example.prompt, /Markdown|Excel/)
    assert.ok(example.prompt.length <= 16000)
    assert.deepEqual(Object.keys(example).sort(), ['description', 'id', 'prompt', 'title'])
  }
})
