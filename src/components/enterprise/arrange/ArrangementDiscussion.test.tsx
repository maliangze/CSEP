import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { compileFunction } from 'node:vm'
import * as icons from 'lucide-react'
import * as React from 'react'
import * as jsxRuntime from 'react/jsx-runtime'
import { renderToStaticMarkup } from 'react-dom/server'
import * as ts from 'typescript'
type ComposerProps = React.ComponentProps<typeof import('../scheduled/ScheduledFollowupComposer').ResultFollowupComposer>
import type { ElectronAPI } from '../../../shared/ipc'

type Component = typeof import('./ArrangementDiscussion').ArrangementDiscussion
type DiscussionApi = Pick<ElectronAPI, 'getArrangementDiscussion' | 'sendArrangementDiscussion'>
type SendResult = Awaited<ReturnType<DiscussionApi['sendArrangementDiscussion']>>

const filename = fileURLToPath(new URL('./ArrangementDiscussion.tsx', import.meta.url))
const source = ts.transpileModule(readFileSync(filename, 'utf8'), { compilerOptions: {
  module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX,
} }).outputText
const load = compileFunction(source, ['require', 'exports', 'window'], { filename })

async function mount(overrides: { work?: Partial<Parameters<Component>[0]['work']>; workspace?: Partial<Parameters<Component>[0]['workspace']> } = {}) {
  const cells: unknown[] = []
  const effects = new Map<number, { deps: unknown[]; dispose?: () => void }>()
  let cursor = 0
  const hooks = {
    useLayoutEffect(run: () => void | (() => void), deps: unknown[]) {
      hooks.useEffect(run, deps)
    },
    useState(initial: unknown) {
      const index = cursor++
      if (!(index in cells)) cells[index] = initial
      return [cells[index], (value: unknown) => { cells[index] = typeof value === 'function' ? value(cells[index]) : value }]
    },
    useRef(initial: unknown) {
      const index = cursor++
      return cells[index] ??= { current: initial }
    },
    useEffect(run: () => void | (() => void), deps: unknown[]) {
      const index = cursor++
      const old = effects.get(index)
      if (old?.deps.every((value, i) => Object.is(value, deps[i]))) return
      old?.dispose?.()
      effects.set(index, { deps, dispose: run() || undefined })
    },
  }
  const requests: Array<{ input: Parameters<DiscussionApi['sendArrangementDiscussion']>[0]; resolve: (result: SendResult) => void; reject: (error: Error) => void }> = []
  const api: DiscussionApi = {
    async getArrangementDiscussion() { return { success: true, discussion: { taskId: 'task', messages: [] } } },
    sendArrangementDiscussion: input => new Promise((resolve, reject) => { requests.push({ input, resolve, reject }) }),
  }
  const exports = {} as { ArrangementDiscussion: Component }
  const deps: Record<string, unknown> = { react: hooks, 'react/jsx-runtime': jsxRuntime, 'lucide-react': icons,
    '../../../features/enterprise/scheduled-task-model': { scheduledResultFiles: () => [] },
    '../../../features/enterprise/general-assistant': { GENERAL_ASSISTANT_ID: 'general' },
    '../scheduled/ScheduledFollowupComposer': { ResultFollowupComposer: 'mock-composer' },
  }
  load((id: string) => deps[id], exports, { electronAPI: api })
  const render = () => {
    cursor = 0
    const props = { work: { id: 'task', status: 'completed', isActive: false, steps: [], ...overrides.work },
      workspace: overrides.workspace ?? {} } as Parameters<Component>[0]
    const tree = exports.ArrangementDiscussion(props)
    const find = <P,>(type: string, label?: string): P => {
      const queue = [tree as React.ReactNode]
      while (queue.length) {
        const element = queue.shift()
        if (!React.isValidElement<{ children?: React.ReactNode }>(element)) continue
        if (element.type === type && (label === undefined || React.Children.toArray(element.props.children).includes(label))) return element.props as P
        queue.push(...React.Children.toArray(element.props.children))
      }
      throw new Error(`Missing element: ${type}`)
    }
    const composer = find<ComposerProps>('mock-composer')
    return { html: renderToStaticMarkup(tree), composer, button: (label: string) => find<React.ComponentProps<'button'>>('button', label) }
  }
  render()
  await new Promise<void>(resolve => setImmediate(resolve))
  return {
    requests, render,
    send(value: string) {
      const composer = render().composer
      return composer.onSubmit('employee', value, { modelId: 'model', knowledge: { mode: 'none', knowledgeBaseIds: [] },
        permissions: {} as Parameters<ComposerProps['onSubmit']>[2]['permissions'], attachmentRefs: [] })
    },
    dispose() { effects.forEach(effect => effect.dispose?.()) },
  }
}

const settle = () => new Promise<void>(resolve => setImmediate(resolve))

test('shows a submitted message before the reply, then reconciles without duplicating it', async () => {
  const page = await mount()
  const sent = page.send('Where is the cover?')
  assert.equal(await page.send('Where is the cover?'), false)
  const pending = page.render()
  assert.equal(page.requests.length, 1)
  assert.equal(pending.composer.disabled, true)
  assert.match(pending.html, /正在回复/)
  assert.match(pending.html, /role="log".*Where is the cover\?/)
  assert.doesNotMatch(pending.html, /编排助手/)
  const { input, resolve } = page.requests[0]!
  resolve({ success: true, discussion: { taskId: 'task', messages: [
    { id: input.requestId, role: 'user', content: input.message, createdAt: 1 },
    { id: 'reply', role: 'assistant', content: 'The cover is saved.\n<nodeId>', createdAt: 2 },
  ] } })
  assert.equal(await sent, true)
  const { html } = page.render()
  assert.equal((html.match(/Where is the cover\?/g) ?? []).length, 1)
  assert.match(html, /Where is the cover\?.*The cover is saved\./)
  assert.doesNotMatch(html, /正在回复/)
  const replied = page.render()
  assert.match(replied.html, /The cover is saved\.\n&lt;nodeId&gt;/)
  assert.equal(replied.composer.disabled, false)
  assert.ok(replied.composer.followup?.prompts?.some(prompt => prompt.label === '查看执行过程'))
  assert.equal(page.requests.length, 1)
  page.dispose()
})

test('restores the exact draft on failure and reuses the request ID when retrying it', async () => {
  const page = await mount()
  const draft = '  Check the results\nagain.  '
  const submitted = page.send(draft)
  const first = page.requests[0]!
  first.resolve({ success: false })
  await settle()
  assert.equal(await submitted, false)
  const failed = page.render()
  assert.equal(failed.composer.disabled, false)
  assert.match(failed.html, /role="alert"/)
  assert.doesNotMatch(failed.html, /role="log"|正在回复/)
  const retry = page.send(draft)
  assert.deepEqual(page.requests[1]!.input, first.input)
  page.requests[1]!.reject(new Error('IPC disconnected'))
  await settle()
  assert.equal(await retry, false)
  const next = page.send('A different question')
  assert.notEqual(page.requests[2]!.input.requestId, first.input.requestId)
  page.dispose()
  page.requests[2]!.reject(new Error('Late response after leaving the page'))
  await settle()
  assert.equal(await next, false)
})

test('only the latest confirmation submits, retries use the same ID and a receipt links to the new execution', async () => {
  const calls: unknown[] = []
  const routes: unknown[] = []
  let finish!: () => void
  const works: Parameters<Component>[0]['work'][] = []
  const page = await mount({ workspace: { works, navigate: route => { routes.push(route) },
    rerunWork: (...args) => { calls.push(args); return new Promise<void>(resolve => { finish = resolve }) } } })
  const sent = page.send('重跑')
  page.requests[0]!.resolve({ success: true, discussion: { taskId: 'task', messages: ['old-reply', 'new-reply'].map(id => ({
    role: 'assistant', id, createdAt: 1, content: id, action: { kind: 'rerun', input: 'snapshot', response: id },
  })) } })
  await sent
  assert.equal(page.render().html.match(/确认重新执行/g)?.length, 1)
  const click = page.render().button('确认重新执行').onClick!
  click({} as React.MouseEvent<HTMLButtonElement>)
  click({} as React.MouseEvent<HTMLButtonElement>)
  assert.deepEqual(calls, [['task', 'snapshot', 'new-reply']])
  assert.equal(page.render().button('正在提交…').disabled, true)
  finish()
  await settle()
  page.render().button('确认重新执行').onClick?.({} as React.MouseEvent<HTMLButtonElement>)
  assert.deepEqual(calls[1], calls[0])
  works.push({ id: 'run2', status: 'arranging', createdAt: 2, executionGroup: { rootTaskId: 'task', number: 2, discussionMessageId: 'new-reply' } } as typeof works[number])
  finish()
  await settle()
  assert.doesNotMatch(page.render().html, /确认重新执行|将沿用原输入/)
  assert.match(page.render().html, /new-reply.*已提交重新执行/)
  works[0] = { ...works[0]!, status: 'completed' }
  assert.match(page.render().html, /new-reply.*重新执行已完成/)
  page.render().button('查看执行记录').onClick?.({} as React.MouseEvent<HTMLButtonElement>)
  assert.deepEqual(routes, [{ name: 'work', workId: 'task', executionTaskId: 'run2' }])
  page.dispose()
})

test('scheduled rerun choices use the selected work and never trigger a node retry', async () => {
  const reruns: unknown[] = []
  const routes: unknown[] = []
  const page = await mount({ work: { scheduledOrigin: { definitionId: 'definition', occurrenceId: 'occurrence' } },
    workspace: { rerunWork: async (...args) => { reruns.push(args) }, navigate: route => { routes.push(route) },
      retryWork: async () => assert.fail('scheduled work cannot retry individual nodes') } })
  void page.send('重新执行本次任务')
  const { input, resolve } = page.requests[0]!
  assert.deepEqual(Object.keys(input).sort(), ['message', 'requestId', 'taskId'])
  resolve({ success: true, discussion: { taskId: 'task', messages: [
    { id: input.requestId, role: 'user', content: input.message, createdAt: 1 },
    { id: 'rerun', role: 'assistant', content: '请选择输入。', createdAt: 2, action: { kind: 'rerun', input: 'unspecified', response: '请选择输入。' } },
    { id: 'retry', role: 'assistant', content: '请查看记录。', createdAt: 3, action: { kind: 'retry-failed', response: '请查看记录。' } },
  ] } })
  await settle()
  const rendered = page.render()
  assert.deepEqual(reruns, [])
  assert.doesNotMatch(rendered.html, />重试失败节点</)
  for (const label of ['使用当前文件重跑', '沿用原输入重跑', '查看定时执行记录']) {
    rendered.button(label).onClick?.({} as React.MouseEvent<HTMLButtonElement>)
  }
  assert.deepEqual(reruns, [['task', 'current'], ['task', 'snapshot']])
  assert.deepEqual(routes, [{ name: 'scheduled', taskId: 'definition', runId: 'occurrence', view: 'history' }])
  page.dispose()
})
