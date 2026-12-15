import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { compileFunction } from 'node:vm'
import * as React from 'react'
import * as jsx from 'react/jsx-runtime'
import * as ts from 'typescript'
import { scheduledRerunMessage } from '../scheduled/ScheduledFollowupPrompts'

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

function find<P>(node: React.ReactNode, type: string): P {
  const queue = [node]
  while (queue.length) {
    const item = queue.shift()
    if (!React.isValidElement<{ children?: React.ReactNode }>(item)) continue
    if (item.type === type) return item.props as P
    queue.push(...React.Children.toArray(item.props.children))
  }
  throw new Error('Missing ' + type)
}

test('scheduled follow-up imports results, while quick rerun bypasses pending imports and sends no attachments', async () => {
  const calls: unknown[][] = []
  const render = harness('./ChatArrange.tsx', {
    '../../../features/speech/use-speech-input': { useSpeechInput: () => ({ inputProps: { ref: { current: null } } }) },
    '../../feedback/use-operation-feedback': { useOperationFeedback: () => ({ capture: () => ({ isCurrent: () => true }) }) },
    '../../../features/enterprise/composer-connectors': { withComposerConnector: (text: string) => text },
    '../../../features/enterprise/conversation-input': { hasConversationInput: () => true },
    '../attachments/FileMentionPicker': { useFileMention: ({ text, attachments }: { text: string; attachments: unknown[] }) => ({ submissionText: text, attachments }) },
    '../scheduled/ScheduledFollowupPrompts': { ScheduledFollowupPrompts: 'prompts', scheduledRerunMessage },
    '../attachments/AttachmentComposer': { AttachmentComposer: 'attachments' },
    '../attachments/AttachmentDropZone': { AttachmentDropZone: 'dropzone' },
  })
  const draw = () => render('ChatArrange', { employees: [{ id: 'a' }], employeeId: 'a', settings: { modelId: 'm' }, models: ['m'],
    followup: { scheduled: true }, resultFiles: [{ name: 'report', file: { id: 'report' } }],
    onStart: (...args: unknown[]) => { calls.push(args); return false } })
  const session = { sessionId: 'one' }
  const items = [{ attachmentId: 'report' }]
  const attachments = find<{ onChange(items: unknown[]): void; onSessionChange(value: unknown): void
    operationsRef: { current: { addFile(): Promise<unknown[]> } } }>(draw(), 'attachments')
  let finish!: (items: unknown[]) => void
  attachments.operationsRef.current = { addFile: () => new Promise(resolve => { finish = resolve }) }
  attachments.onSessionChange(session)
  const choose = (text: string) => find<{ onSelect(value: string): void }>(draw(), 'prompts').onSelect(text)
  const button = () => find<{ disabled: boolean; onClick(): void }>(draw(), 'button')
  choose('总结成果')
  assert.equal(button().disabled, true)
  choose(scheduledRerunMessage)
  assert.equal(button().disabled, false)
  button().onClick()
  assert.deepEqual(calls[0]?.slice(2), [[], null])
  finish(items)
  await new Promise(resolve => setImmediate(resolve))
  choose('修改本次产物')
  assert.equal(button().disabled, false)
  button().onClick()
  assert.deepEqual(calls[1]?.slice(2), [items, session])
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
