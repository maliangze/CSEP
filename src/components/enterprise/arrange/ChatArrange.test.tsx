import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { compileFunction } from 'node:vm'
import * as React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import * as jsx from 'react/jsx-runtime'
import * as ts from 'typescript'
import { ScheduledFollowupPrompts, scheduledRerunMessage } from '../scheduled/ScheduledFollowupPrompts'

function harness(path: string, dependencies: Record<string, unknown>) {
  const cells: unknown[] = []
  let cursor = 0
  const hooks = {
    useState(initial: unknown) {
      const i = cursor++
      if (!(i in cells)) cells[i] = typeof initial === 'function' ? initial() : initial
      return [cells[i], (value: unknown) => { cells[i] = typeof value === 'function' ? value(cells[i]) : value }]
    },
    useRef(initial: unknown) { return cells[cursor++] ??= { current: initial } },
    useCallback(fn: unknown) { return fn },
    useEffect(fn: () => void) { fn() },
  }
  const source = ts.transpileModule(readFileSync(new URL(path, import.meta.url), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
  }).outputText
  const modules: Record<string, unknown> = { react: hooks, 'react/jsx-runtime': jsx, ...dependencies }
  const exports: Record<string, (props: unknown) => React.ReactElement> = {}
  compileFunction(source, ['require', 'exports'])((id: string) => modules[id] ?? {}, exports)
  return (name: string, props: unknown) => { cursor = 0; return exports[name]!(props) }
}

function findElement(node: React.ReactNode, type: string): React.ReactElement {
  const queue = [node]
  while (queue.length) {
    const item = queue.shift()
    if (!React.isValidElement<{ children?: React.ReactNode }>(item)) continue
    if (item.type === type) return item
    queue.push(...React.Children.toArray(item.props.children))
  }
  throw new Error('Missing ' + type)
}

function find<P>(node: React.ReactNode, type: string): P {
  return findElement(node, type).props as P
}

function chatHarness() {
  return harness('./ChatArrange.tsx', {
    '../../../features/speech/use-speech-input': { useSpeechInput: () => ({ inputProps: { ref: { current: null } } }) },
    '../../feedback/use-operation-feedback': { useOperationFeedback: () => ({ capture: () => ({ isCurrent: () => true }) }) },
    '../../../features/enterprise/composer-connectors': { withComposerConnector: (text: string, connector?: string) => connector ? connector + text : text },
    '../../../features/enterprise/conversation-input': { hasConversationInput: () => true },
    '../attachments/FileMentionPicker': { useFileMention: ({ text, attachments }: { text: string; attachments: unknown[] }) => ({ submissionText: text, attachments }) },
    '../scheduled/ScheduledFollowupPrompts': { ScheduledFollowupPrompts: 'prompts', scheduledRerunMessage },
    '../attachments/AttachmentComposer': { AttachmentComposer: 'attachments' },
    '../attachments/AttachmentDropZone': { AttachmentDropZone: 'dropzone' },
  })
}

test('scheduled follow-up prompts show the permission of the linked execution', () => {
  const render = (filePermission?: React.ComponentProps<typeof ScheduledFollowupPrompts>['filePermission']) =>
    renderToStaticMarkup(<ScheduledFollowupPrompts draft="" disabled={false} filePermission={filePermission} onSelect={() => {}} />)
  assert.match(render('workspace-edit'), /追问文件权限 · 工作区内修改/)
  assert.match(render('read-only'), /追问文件权限 · 仅可查看/)
  assert.match(render('full-local'), /追问文件权限 · 本机可读，写入需确认/)
  assert.match(render('unknown'), /追问文件权限 · 待确认/)
  assert.doesNotMatch(render(), /追问文件权限|不继承原定时任务权限/)
})

test('adding results after an initial session failure restarts import and keeps retry available', () => {
  const render = chatHarness()
  const draw = () => render('ChatArrange', { employees: [{ id: 'a' }], employeeId: 'a', settings: { modelId: 'm' }, models: ['m'],
    followup: {}, resultFiles: [{ name: 'report', file: { id: 'report' } }] })
  const first = findElement(draw(), 'attachments').key
  find<{ onClick(): void }>(draw(), 'button').onClick()
  const retry = findElement(draw(), 'attachments').key
  assert.notEqual(retry, first)
  find<{ onError(message: string): void }>(draw(), 'attachments').onError('unavailable')
  find<{ onClick(): void }>(draw(), 'button').onClick()
  assert.notEqual(findElement(draw(), 'attachments').key, retry)
})

test('local follow-up offers optional snapshots instead of automatically attaching duplicates', () => {
  const render = chatHarness()
  const draw = () => render('ChatArrange', { employees: [{ id: 'a' }], employeeId: 'a', settings: { modelId: 'm' }, models: ['m'],
    followup: { scheduled: true, filePermission: 'full-local' }, resultFiles: [{ name: 'report', file: { id: 'report' } }] })
  assert.match(JSON.stringify(find<{ children: unknown }>(draw(), 'button').children), /快照/)
})

test('workspace follow-up imports results, while quick rerun bypasses pending imports and sends no attachments', async () => {
  const calls: unknown[][] = []
  const render = chatHarness()
  const draw = () => render('ChatArrange', { employees: [{ id: 'a' }], employeeId: 'a', settings: { modelId: 'm', permissions: { preset: 'workspace-edit' } }, models: ['m'],
    followup: { scheduled: true, filePermission: 'workspace-edit' }, resultFiles: [{ name: 'report', file: { id: 'report' } }],
    onStart: (...args: unknown[]) => { calls.push(args); return false } })
  assert.equal(find<{ filePermission: string }>(draw(), 'prompts').filePermission, 'workspace-edit')
  const session = { sessionId: 'one' }
  const items = [{ attachmentId: 'report' }]
  const attachments = find<{ onChange(items: unknown[]): void; onSessionChange(value: unknown): void
    operationsRef: { current: { addFile(): Promise<unknown[]> } } }>(draw(), 'attachments')
  let finish!: (items: unknown[]) => void
  attachments.operationsRef.current = { addFile: () => new Promise(resolve => { finish = resolve }) }
  attachments.onSessionChange(session)
  find<{ onConnectorChange(value: string): void }>(draw(), 'attachments').onConnectorChange('mail')
  const choose = (text: string) => find<{ onSelect(value: string): void }>(draw(), 'prompts').onSelect(text)
  const button = () => find<{ disabled: boolean; onClick(): void }>(draw(), 'button')
  choose('总结成果')
  assert.equal(button().disabled, true)
  choose(scheduledRerunMessage)
  assert.equal(button().disabled, false)
  button().onClick()
  assert.deepEqual(calls[0]?.slice(2), [[], null])
  assert.equal(calls[0]?.[1], scheduledRerunMessage)
  finish(items)
  await new Promise(resolve => setImmediate(resolve))
  choose('修改本次产物')
  assert.equal(button().disabled, false)
  button().onClick()
  assert.deepEqual(calls[1]?.slice(2), [items, session])
  assert.equal(calls[1]?.[1], 'mail修改本次产物')
})

test('only a successful arrangement reply replaces the attachment and connector composer', async () => {
  let success = false
  const employee = { id: 'a', allowedModels: ['m'] }
  const render = harness('../scheduled/ScheduledFollowupComposer.tsx', {
    '../../../features/enterprise/general-assistant': { generalAssistant: () => employee },
    '../../../features/enterprise/run-settings': { defaultConversationRunSettings: () => ({}) },
    '../../../features/enterprise/use-task-model': { useTaskModel: () => ({ modelId: 'm', commit() {} }) },
    '../../workspace/model-preference-scope': { useModelPreference: () => ({}) },
    '../arrange/ChatArrange': { ChatArrange: 'chat' },
  })
  const draw = () => render('ResultFollowupComposer', { work: {}, workspace: { myEmployees: [] }, followup: {},
    onSubmit: async () => success })
  const first = draw()
  const submit = () => find<{ onStart(id: string, text: string, items: unknown[]): Promise<boolean> }>(draw(), 'chat').onStart('a', 'message', [])
  assert.equal(await submit(), false)
  assert.equal(draw().key, first.key)
  success = true
  assert.equal(await submit(), true)
  assert.notEqual(draw().key, first.key)
})
