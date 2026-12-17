import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { Type } from 'typebox'
import { z } from 'zod'
import { browserWorkspaceDisplayUrl, browserWorkspaceUrl } from '../../../src/shared/browser-workspace'
import { approvalBrowserOrigin, type WorkspaceBrowserAction } from '../../../src/shared/tool-approval'
import { redactText } from '../../common/redact'
import { browserWorkspaceAllowsRedirect } from '../../common/browser-workspace-navigation'
import { BrowserWorkspaceActionDenied, BrowserWorkspaceNavigationFailed, BrowserWorkspacePolicyDenied, BrowserWorkspaceRedirectBlocked, type BrowserWorkspaceAgent, type BrowserWorkspacePage } from '../../domain/browser-workspace'
import { BrowserAssetStore } from '../../data/browser-asset-store'
import type { BrowserHandoff } from './pi-browser-owner'
import type { BrowserRateLimit } from './pi-browser-access-guard'
import type { BrowserCallAdmission, McpRuntime, McpToolResult } from './pi-mcp-client'
import { toolOperationKey } from './tool-progress-guard'

const target = z.string().regex(/^e[1-9][0-9]{0,2}$/)
const text = z.string().max(12_000)
const selector = z.string().min(1).max(300)
const key = z.enum(['Enter', 'Tab', 'Escape', 'Backspace', 'Delete', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End', 'PageUp', 'PageDown'])
const snapshotResult = z.object({
  text: z.string(), limited: z.boolean(),
  controls: z.array(z.object({ ref: z.string(), role: z.string(), label: z.string(), url: z.string().optional() })),
})
const point = z.object({ x: z.number().finite().min(0), y: z.number().finite().min(0) })
const noInput = z.object({}).strict()
const referenceActions = new Set<WorkspaceBrowserAction>(['click', 'type', 'fill_form', 'select_option'])
const mutatingActions = new Set<WorkspaceBrowserAction>(['navigate', 'navigate_back', 'click', 'type', 'press_key', 'fill_form', 'select_option', 'take_screenshot'])
const staleTarget = '浏览器页面、标签页或元素已变化，本次操作未执行。请重新读取后再操作。'

interface BrowserCallPermit {
  operation: string
  scope: string
}

interface BrowserSnapshot {
  generation: string
  revision: number
  url: string
}

export function createEmbeddedBrowserRuntime(
  workspace: BrowserWorkspaceAgent,
  waitForHuman?: BrowserHandoff,
  outputs?: { path: string; taskId: string },
): McpRuntime {
  type Tool = McpRuntime['tools'][number]
  const tools: Tool[] = []
  const lifetime = new AbortController()
  const snapshots = new Map<number, BrowserSnapshot>()
  const calls = new Map<string, (id: string, input: unknown) => BrowserCallAdmission>()
  const permits = new Map<string, BrowserCallPermit>()
  const limits = new Map<string, { value: BrowserRateLimit; until: number }>()
  let controlRevision = workspace.state().controlRevision
  let pending: Promise<unknown> = Promise.resolve()

  const current = () => {
    const page = workspace.current()
    if (!page || !browserWorkspaceUrl(page.url)) throw new BrowserOperationDenied('请先打开网页。')
    return page
  }
  function scopeKey(action: WorkspaceBrowserAction | 'set_mode'): string {
    const state = workspace.state()
    const page = workspace.current()
    const tabs = action === 'tabs' ? state.tabs.map(({ id, url, title }) => [id, url, title]) : undefined
    const generation = page && action !== 'set_mode' && referenceActions.has(action) ? snapshots.get(page.id)?.generation : undefined
    const loading = state.tabs.find(tab => tab.id === state.activeId)?.loading
    return toolOperationKey(action, [state.controlRevision, state.activeId, page?.id, page?.revision, page?.url, loading, tabs, generation])
  }
  function prepare(action: WorkspaceBrowserAction | 'set_mode', toolName: string, id: string, data: unknown): BrowserCallAdmission {
    if (lifetime.signal.aborted || permits.has(id)) return { kind: 'blocked', reason: '当前浏览器调用不可用。' }
    const state = workspace.state()
    if (state.controlRevision !== controlRevision) {
      controlRevision = state.controlRevision
      snapshots.clear()
    }
    if (state.paused) return { kind: 'blocked', reason: '浏览器已暂停，请等待用户点击“继续 AI”。' }
    const page = workspace.current()
    const params = data as { url?: string; action?: string; index?: number; target?: string }
    if (action === 'navigate') {
      const reason = !params.url || !browserWorkspaceUrl(params.url) ? '请输入有效的公网 HTTPS 网址。' : workspace.navigationError(params.url)
      if (reason) return { kind: 'blocked', reason }
    }
    const snapshot = page && snapshots.get(page.id)
    if (action !== 'set_mode' && referenceActions.has(action) &&
      (!page || !snapshot || snapshot.revision !== page.revision || snapshot.url !== page.url)) return { kind: 'blocked', reason: staleTarget }
    if (permits.size >= 64) {
      const oldest = permits.keys().next().value
      if (oldest !== undefined) permits.delete(oldest)
    }
    const permit = { operation: toolOperationKey(toolName, data), scope: scopeKey(action) }
    permits.set(id, permit)
    return { kind: 'allow' }
  }
  function limit(url: string, trigger?: BrowserRateLimit['trigger']): BrowserRateLimit | undefined {
    const origin = browserWorkspaceUrl(url)?.origin
    if (!origin) return
    if (trigger) {
      const value = { origin, trigger }
      limits.set(origin, { value, until: Date.now() + 5 * 60_000 })
      return value
    }
    const existing = limits.get(origin)
    if (existing && existing.until > Date.now()) return existing.value
    limits.delete(origin)
  }
  function assertSite(url: string, status?: number): void {
    const blocked = limit(url, status === 429 ? 'http-429' : undefined)
    if (blocked) throw new SiteLimited(blocked)
  }
  async function snapshot(page: BrowserWorkspacePage, signal: AbortSignal): Promise<unknown> {
    assertSite(page.url, page.status)
    const generation = randomUUID()
    const revision = page.revision
    const url = page.url
    const result = snapshotResult.parse(await page.inspect({ action: 'snapshot', generation }))
    signal.throwIfAborted()
    if (page.revision !== revision || page.url !== url) throw new BrowserOperationDenied(staleTarget)
    if (result.limited) {
      const blocked = limit(page.url, 'page-message')
      if (blocked) throw new SiteLimited(blocked)
    }
    snapshots.set(page.id, { generation, revision, url })
    return { source: 'untrusted-web-page', url: browserWorkspaceDisplayUrl(url), title: workspace.state().tabs.find(tab => tab.id === page.id)?.title,
      status: page.status, text: result.text, controls: result.controls.map(control => control.url
        ? { ...control, url: browserWorkspaceDisplayUrl(control.url) } : control) }
  }
  function reference(page: BrowserWorkspacePage, ref: string) {
    assertSite(page.url, page.status)
    const previous = snapshots.get(page.id)
    if (!previous || previous.revision !== page.revision || previous.url !== page.url) throw new BrowserOperationDenied(staleTarget)
    return { generation: previous.generation, index: Number(ref.slice(1)) - 1 }
  }
  const resolved = async (page: BrowserWorkspacePage, ref: string, signal: AbortSignal) => {
    const found = point.safeParse(await page.inspect({ action: 'resolve', ...reference(page, ref) }))
    signal.throwIfAborted()
    if (!found.success) throw new BrowserOperationDenied('元素已变化或不可交互，请重新读取网页。')
    return found.data
  }
  async function fill(page: BrowserWorkspacePage, ref: string, value: string, signal: AbortSignal, slowly = false): Promise<void> {
    if (slowly && value.length > 240) throw new BrowserOperationDenied('逐字输入最多支持 240 字，请改用普通输入。')
    const ready = await page.inspect({ action: 'focus', ...reference(page, ref) })
    signal.throwIfAborted()
    if (!ready) throw new BrowserOperationDenied('该元素不能由 AI 填写。如果需要输入敏感信息，请使用人工接管。')
    if (!value) { await page.key('Backspace'); return }
    if (!slowly) { await page.type(value); return }
    let partiallyTyped = false
    try {
      for (const char of value) {
        signal.throwIfAborted()
        await page.type(char)
        partiallyTyped = true
        await delay(25, undefined, { signal })
      }
    } catch (error) {
      if (partiallyTyped) throw new BrowserOperationDenied('部分文本可能已输入，请核对网页后再继续。', true)
      throw error
    }
  }
  async function setOptions(page: BrowserWorkspacePage, ref: string, action: 'select' | 'check', values: string[], signal: AbortSignal): Promise<void> {
    signal.throwIfAborted()
    const ready = await page.inspect({ action, ...reference(page, ref), values })
    if (!ready) throw new BrowserOperationDenied('网页选项不可用，请核对页面和当前表单。')
  }
  const tool = <T extends z.ZodType>(
    name: WorkspaceBrowserAction | 'set_mode', description: string, schema: T,
    execute: (input: z.output<T>, signal: AbortSignal) => unknown | Promise<unknown>,
  ) => {
    const toolName = `browser_${name}`
    const fullName = `mcp__playwright__${toolName}`
    calls.set(fullName, (id, input) => {
      const parsed = schema.safeParse(input)
      return parsed.success ? prepare(name, toolName, id, parsed.data) : { kind: 'blocked', reason: '浏览器参数无效。' }
    })
    tools.push({
      name: fullName, label: description, promptSnippet: description, description,
      parameters: Type.Unsafe<Record<string, unknown>>(z.toJSONSchema(schema)),
      executionMode: 'sequential',
      execute: (id, input, signal) => {
        const run = async (): Promise<McpToolResult> => {
          let combined = AbortSignal.any([lifetime.signal, AbortSignal.timeout(name === 'set_mode' ? 210_000 : 25_000), ...(signal ? [signal] : [])])
          let operation: Awaited<ReturnType<BrowserWorkspaceAgent['beginOperation']>> | undefined
          const result = (value: unknown, isError = false): McpToolResult => ({
            content: [{ type: 'text', text: redactText(JSON.stringify(value), 64_000) }],
            details: { serverName: 'playwright', toolName, isError },
          })
          const parsed = schema.safeParse(input)
          const permit = permits.get(id)
          permits.delete(id)
          if (!parsed.success || combined.aborted) return { ...result({ error: '浏览器参数无效或调用已取消。' }, true),
            details: { serverName: 'playwright', toolName, isError: true, notExecuted: true } }
          try {
            if (!permit || permit.operation !== toolOperationKey(toolName, parsed.data) || permit.scope !== scopeKey(name)) {
              return { ...result({ error: staleTarget }, true),
                details: { serverName: 'playwright', toolName, isError: true, notExecuted: true } }
            }
            if (name !== 'set_mode') {
              operation = await workspace.beginOperation(combined)
              combined = operation.signal
              if (permit.scope !== scopeKey(name)) throw new BrowserWorkspaceActionDenied(staleTarget)
            }
            const output = await execute(parsed.data, combined)
            combined.throwIfAborted()
            return result(output)
          } catch (error) {
            const failure = result({ error: combined.aborted ? '浏览器操作超时或已取消，请核实页面后再操作。'
              : error instanceof SiteLimited ? '站点正在限制访问，请停止自动访问该站点。'
              : error instanceof BrowserWorkspaceRedirectBlocked ? `已请求原网页，跨站跳转到 ${approvalBrowserOrigin(error.origin) ?? '另一站点'} 已拦截。请核对跳转目标后再打开。`
              : error instanceof BrowserWorkspaceActionDenied ? error.message
              : error instanceof BrowserOperationDenied || error instanceof HandoffClosed || error instanceof PageHttpError || error instanceof BrowserWorkspaceNavigationFailed
                ? error.message : '网页操作未完成，请确认标签页和页面状态。' }, true)
            if (error instanceof SiteLimited) failure.details.browserRateLimit = error.limit
            else if (error instanceof HandoffClosed) failure.details.browserSessionClosed = true
            else if (error instanceof PageHttpError) failure.details.browserHttpStatus = error.status
            else if (error instanceof BrowserWorkspaceActionDenied) failure.details.notExecuted = true
            else if (error instanceof BrowserWorkspaceRedirectBlocked) return failure
            else if (combined.aborted || (error instanceof BrowserOperationDenied ? error.uncertain : name !== 'set_mode' && mutatingActions.has(name))) {
              failure.details.executionUncertain = true
            }
            return failure
          } finally { operation?.finish() }
        }
        const next = pending.then(run, run)
        pending = next
        return next
      },
    })
  }

  tool('navigate', '在当前标签页打开指定网页。', z.object({ url: z.string().max(4096) }).strict(), async ({ url }, signal) => {
    const requested = browserWorkspaceUrl(url)
    if (!requested) throw new BrowserOperationDenied('请输入有效的公网 HTTPS 网址。')
    const reason = workspace.navigationError(requested.href)
    if (reason) throw new BrowserWorkspacePolicyDenied(reason)
    assertSite(url)
    const existing = workspace.current()
    const page = existing ?? workspace.open()
    if (!existing) workspace.reveal(false)
    await page.navigate(requested.href, signal)
    signal.throwIfAborted()
    assertSite(page.url, page.status)
    if (page.status && page.status >= 400) throw new PageHttpError(page.status)
    const final = browserWorkspaceUrl(page.url)
    if (!final || !browserWorkspaceAllowsRedirect(requested.href, final.href)) {
      return { initialized: true, message: '网页已跳转，如需读取请调用网页快照工具。' }
    }
    return snapshot(page, signal)
  })
  tool('snapshot', '读取活动标签页的文字、链接和元素编号。', noInput, (_, signal) => snapshot(current(), signal))
  tool('navigate_back', '返回活动标签页的上一页。', noInput, () => { const page = current(); assertSite(page.url, page.status); page.back(); return { requested: true } })
  tool('click', '点击快照中的元素。', z.object({ target, element: z.string().max(500).optional(),
    button: z.enum(['left', 'right', 'middle']).optional(), doubleClick: z.boolean().optional() }).strict(),
  async (input, signal) => {
    const page = current()
    const { x, y } = await resolved(page, input.target, signal)
    const button = input.button ?? 'left'
    await page.click(x, y, 1, button)
    if (input.doubleClick) {
      try { signal.throwIfAborted(); await page.click(x, y, 2, button) }
      catch { throw new BrowserOperationDenied('首次点击已派发，其余动作未确认。请核对网页。', true) }
    }
    return { clicked: true, message: '请核对操作结果。' }
  })
  tool('type', '向快照中的文本输入框输入内容。', z.object({
    target, text, element: z.string().max(500).optional(), submit: z.boolean().optional(), slowly: z.boolean().optional(),
  }).strict(), async (input, signal) => {
    const page = current()
    await fill(page, input.target, input.text, signal, input.slowly)
    if (input.submit) {
      try { signal.throwIfAborted(); await page.key('Enter') }
      catch { throw new BrowserOperationDenied('文本已输入，提交结果未确认。请核对网页。', true) }
    }
    return { typed: true }
  })
  tool('fill_form', '填写快照中的表单字段，包括文本框、复选框、单选框和下拉框。', z.object({
    fields: z.array(z.object({
      name: z.string().max(500), target, type: z.enum(['textbox', 'checkbox', 'radio', 'combobox', 'slider']), value: text,
    }).strict()).min(1).max(20),
  }).strict(), async ({ fields }, signal) => {
    const page = current()
    const completed: string[] = []
    for (const field of fields) {
      try {
        if (field.type === 'slider') throw new BrowserOperationDenied('滑块请使用人工接管。')
        if (field.type === 'textbox') await fill(page, field.target, field.value, signal)
        else if (field.type === 'combobox') await setOptions(page, field.target, 'select', [field.value], signal)
        else if (['true', 'false'].includes(field.value)) await setOptions(page, field.target, 'check', [field.value], signal)
        else throw new BrowserOperationDenied('选中状态应为 true 或 false。')
        completed.push(field.target)
      } catch (error) {
        if (completed.length) throw new BrowserOperationDenied(`已填写 ${completed.join('、')}，其余字段未确认，请重新读取页面核对。`, true)
        throw error
      }
    }
    return { filled: completed }
  })
  tool('select_option', '选择快照中的下拉框选项。', z.object({
    target, element: z.string().max(500).optional(), values: z.array(z.string().max(500)).min(1).max(20),
  }).strict(), async (input, signal) => {
    await setOptions(current(), input.target, 'select', input.values, signal)
    return { selected: true }
  })
  tool('press_key', '在活动标签页发送一个导航或编辑按键。', z.object({ key }).strict(), async (input, signal) => {
    const page = current()
    assertSite(page.url, page.status)
    signal.throwIfAborted()
    await page.key(input.key)
    return { pressed: true }
  })
  tool('tabs', '列出、新建、选择或关闭对话中的标签页。', z.object({
    action: z.enum(['list', 'new', 'select', 'close']), index: z.number().int().min(0).max(11).optional(),
  }).strict(), input => {
    const state = workspace.state()
    const id = input.index === undefined ? state.activeId : state.tabs[input.index]?.id
    if (input.action === 'new') workspace.open()
    if (input.action === 'select' || input.action === 'close') {
      if (id == null) throw new BrowserOperationDenied('指定的标签页不存在。')
      if (input.action === 'select') workspace.select(id)
      else { workspace.close(id); snapshots.delete(id) }
    }
    const next = workspace.state()
    return next.tabs.map(({ id, title, url }, index) => ({ index, title, url, active: id === next.activeId }))
  })
  tool('close', '关闭活动标签页。', noInput, () => {
    const id = workspace.state().activeId
    if (id !== null) { workspace.close(id); snapshots.delete(id) }
    return { closed: id !== null }
  })
  tool('wait_for', '等待指定页面文字出现、消失或经过一定时间。', z.object({
    text: z.string().min(1).max(500).optional(), textGone: z.string().min(1).max(500).optional(), time: z.number().min(0).max(10).optional(),
  }).strict(), async (input, signal) => {
    const page = current()
    if (input.time !== undefined) await delay(input.time * 1000, undefined, { signal })
    if (!input.text && !input.textGone) return { ready: true }
    for (let i = 0; i < 20; i++) {
      assertSite(page.url, page.status)
      const value = snapshotResult.parse(await page.inspect({ action: 'probe' }))
      if ((!input.text || value.text.includes(input.text)) && (!input.textGone || !value.text.includes(input.textGone))) return { ready: true }
      await delay(500, undefined, { signal })
    }
    throw new BrowserOperationDenied('等待期间未观察到指定文字状态。')
  })
  tool('scroll', '滚动指定网页容器。', z.object({
    container: selector, direction: z.enum(['up', 'down']).optional(),
  }).strict(), input => { const page = current(); assertSite(page.url, page.status); return page.inspect({ action: 'scroll', ...input }) })
  tool('extract', '从活动标签页的指定容器提取可见文本、链接和媒体地址。', z.object({
    container: selector, item: selector.optional(), limit: z.number().int().min(1).max(30).optional(),
    offset: z.number().int().min(0).max(20_000).optional(), fields: z.array(z.object({
      key: z.string().regex(/^[a-zA-Z][a-zA-Z0-9_]{0,31}$/), selector: selector.optional(), kind: z.enum(['text', 'link', 'media']),
    }).strict()).min(1).max(8),
  }).strict(), input => { const page = current(); assertSite(page.url, page.status); return page.inspect({ action: 'extract', ...input }) })
  if (outputs) {
    const store = new BrowserAssetStore(outputs.path, outputs.taskId)
    tool('take_screenshot', '将活动网页截图保存为当前对话成果。', noInput, async (_, signal) => {
      const page = current()
      assertSite(page.url, page.status)
      const bytes = await page.screenshot()
      return store.save('网页截图', bytes, 'png', signal)
    })
  }
  tool('set_mode', '在右侧打开浏览器工作区，供用户查看或接管。', z.object({
    mode: z.enum(['visible', 'background']), purpose: z.enum(['handoff', 'observe']).optional(),
  }).strict(), async ({ mode, purpose }, signal) => {
    if (mode === 'background') {
      workspace.reveal(false)
      return { mode: 'visible', message: '浏览器工作区在右侧保持可见，用户可随时暂停并接管。' }
    }
    const page = current()
    const handoff = purpose === 'handoff'
    if (handoff && !waitForHuman) throw new BrowserOperationDenied('当前会话无法请求人工接管。')
    workspace.reveal(handoff)
    if (!handoff) return { mode }
    snapshots.clear()
    try {
      const completed = await waitForHuman!({ signal })
      if (!completed) {
        workspace.release()
        throw new HandoffClosed()
      }
      const returned = workspace.current()
      if (returned?.id !== page.id) return { mode, completed, message: '用户已切换标签页，请读取当前网页。' }
      return { mode, completed }
    } finally {
      try { workspace.finishHandoff() } catch { /* Session was closed while waiting. */ }
    }
  })
  return {
    builtinBrowser: true,
    tools,
    permissions: new Map(tools.map(({ name }) => [name, 'auto-approve'])),
    prepareBrowserCall: (name, id, input) => calls.get(name)?.(id, input),
    beginBrowserLease: () => {
      permits.clear()
      snapshots.clear()
    },
    dispose: async () => { lifetime.abort(); workspace.release() },
  }
}

class BrowserOperationDenied extends Error {
  constructor(message: string, readonly uncertain = false) { super(message) }
}

class SiteLimited extends Error {
  constructor(readonly limit: BrowserRateLimit) { super('Browser site access is limited.') }
}

class HandoffClosed extends Error {
  constructor() { super('人工接管已取消或超时，浏览器会话已结束。') }
}

class PageHttpError extends Error {
  constructor(readonly status: number) { super(`网页响应 HTTP ${status}。请核对网址或查看是否需要人工登录。`) }
}
