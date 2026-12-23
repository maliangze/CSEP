import * as assert from 'node:assert/strict'
import { test } from 'node:test'
import type { ExtensionAPI, ToolCallEvent, ToolCallEventResult } from '@earendil-works/pi-coding-agent'
import { browserWorkspaceFixture } from './browser-workspace-fixture'
import { browserContinuationTools, compactBrowserHistory, createEmbeddedBrowserRuntime } from './pi-browser-workspace'
import { SharedBrowserOwner } from './pi-browser-owner'
import { browserWorkspaceAllowsPage } from '../../bootstrap/browser-workspace-network'
import { buildExtensions } from './pi-coding-agent-adapter'
import { BrowserWorkspaceDataResponse, BrowserWorkspacePolicyDenied } from '../../domain/browser-workspace'
import { browserWorkspaceAllowsRedirect, browserWorkspaceLoadError, sameLoginSite } from '../../common/browser-workspace-navigation'
import { isScheduledWebsiteSource } from '../../../src/shared/browser-navigation'
import type { PiAgentSessionConfig } from './pi-agent-runtime'

const name = (action: string) => `mcp__playwright__browser_${action}`
const fixture = (capture?: () => Promise<Buffer>) => browserWorkspaceFixture(capture, browserWorkspaceAllowsPage)

test('authorized same-site redirects can land on a sibling host', () => {
  const source = 'https://www.example.com/'
  const target = 'https://merchant.example.com/orders'
  assert.equal(sameLoginSite(source, target), true)
  assert.equal(browserWorkspaceAllowsRedirect(source, target), true)
  assert.equal(sameLoginSite(source, 'https://example.com.other.org/'), false)
  assert.equal(sameLoginSite('https://a.github.io/', 'https://b.github.io/'), false)
  assert.equal(isScheduledWebsiteSource(target), true)
  for (const path of ['/login/', '/login/?redirectUrl=reports', '/download', '/export', '/?next=reports']) {
    assert.equal(isScheduledWebsiteSource('https://example.com' + path), true)
  }
  assert.equal(isScheduledWebsiteSource('http://example.com/orders'), false)
  assert.equal(isScheduledWebsiteSource('https://127.0.0.1/orders'), false)
  assert.equal(isScheduledWebsiteSource('https://example.com:8443/orders'), false)
})

test('scheduled pagination verifies a lost click receipt without replay or business submission', async t => {
  const seen = new Set<string>()
  const f = browserWorkspaceFixture(undefined, browserWorkspaceAllowsPage, false, undefined, {
    async issue() { return undefined },
    async submit(_tool, operation, _signal, invoke) {
      const key = JSON.stringify(operation)
      assert.ok(!seen.has(key))
      seen.add(key)
      return invoke()
    },
  })
  t.after(() => f.runtime.dispose())
  const page = f.workspace.current()!
  f.loseClickReceipt(1)
  const inspect = page.inspect
  page.inspect = async input => input.action === 'readTable'
    ? { headers: ['number'], rows: [[String(f.clicks()+1)]], current: f.clicks()+1, next: f.clicks() < 2 ? 0 : undefined,
        path: input.prepareNext ? ':root > :nth-child(1)' : undefined }
    : inspect(input)
  f.prepare('snapshot', 's')
  await f.execute('snapshot', 's')
  const input = { expectedRows: 3 }
  const permission = f.runtime.prepareBrowserCall!(name('collect_table'), 'c', input,
    { allowExtract: true, vision: false, tableInputs: new Map() })
  assert.equal(permission?.kind, 'allow')
  const response = await f.execute('collect_table', 'c', input)
  assert.equal(response.details.isError, false, response.content[0].text)
  assert.equal(seen.size, 0)
  assert.equal(f.clicks(), 2)
  assert.equal(response.details.browserTiming?.collection?.lostReceipts, 1)
  assert.equal(response.details.browserTiming?.collection?.verifiedRows, 3)
})

for (const reason of ['changed', 'paused', 'unchanged'] as const) {
  test('scheduled pagination stops without publishing partial data when ' + reason, async t => {
    const f = browserWorkspaceFixture(undefined, browserWorkspaceAllowsPage, false, undefined, {
      async issue() { return undefined }, async submit() { return assert.fail('unexpected submission') },
    })
    t.after(() => f.runtime.dispose())
    const page = f.workspace.current()!
    const inspect = page.inspect
    page.inspect = async input => {
      if (input.action !== 'readTable') return inspect(input)
      if (input.prepareNext && reason === 'paused') f.pause()
      return { headers: ['id'], rows: [[input.prepareNext && reason === 'changed' ? 'other' : '1']],
        current: 1, next: 0, path: ':root > :nth-child(1)' }
    }
    f.prepare('snapshot', 's')
    await f.execute('snapshot', 's')
    const input = { expectedRows: 2 }
    const tableInputs = new Map<string, Buffer>()
    assert.equal(f.runtime.prepareBrowserCall!(name('collect_table'), 'c', input,
      { allowExtract: true, vision: false, tableInputs })?.kind, 'allow')
    const response = await f.execute('collect_table', 'c', input)
    assert.equal(response.details.isError, true)
    assert.equal(tableInputs.size, 0)
    assert.equal(f.clicks(), reason === 'unchanged' ? 1 : 0)
    assert.equal(response.details.browserTiming?.steps, 0)
    assert.equal(response.details.browserTiming?.collection?.stage, reason === 'unchanged' ? 'confirm' : 'prepare')
    if (reason === 'unchanged') assert.equal(response.details.notExecuted, undefined)
  })
}

test('scheduled navigation can reread after a post-dispatch document change', async t => {
  const f = browserWorkspaceFixture(undefined, browserWorkspaceAllowsPage, false, undefined, {
    async issue() { return undefined }, async submit(_tool, _operation, _signal, invoke) { return invoke() },
  })
  t.after(() => f.runtime.dispose())
  const page = f.workspace.current()!
  const inspect = page.inspect
  page.inspect = async () => { throw new Error('document changed') }
  const input = { url: 'https://example.com/orders' }
  assert.equal(f.prepare('navigate', 'go', input)?.kind, 'allow')
  const result = await f.execute('navigate', 'go', input)
  assert.equal(result.details.executionUncertain, undefined)
  assert.equal(result.details.notExecuted, undefined)
  assert.equal(result.details.isError, false)
  page.inspect = inspect
  assert.equal(f.prepare('snapshot', 'retry')?.kind, 'allow')
  assert.equal((await f.execute('snapshot', 'retry')).details.isError, false)
})

for (const reason of ['timeout', 'cancel'] as const) test(`embedded snapshot ${reason} preserves the lease and tab`, async t => {
  const owner = new SharedBrowserOwner()
  t.after(() => owner.dispose())
  const f = fixture()
  const lease = await owner.acquire('chat', async () => f.runtime)
  const snapshot = lease.tools.find(tool => tool.name === name('snapshot'))!
  const controller = new AbortController()
  const workspace = f.workspace
  const page = workspace.current()!
  const inspect = page.inspect
  const release = t.mock.method(workspace, 'release')
  if (reason === 'timeout') t.mock.method(AbortSignal, 'timeout', () => controller.signal)
  page.inspect = async input => {
    controller.abort()
    return inspect(input)
  }
  assert.equal(lease.prepareBrowserCall!(snapshot.name, 'first', {})?.kind, 'allow')
  const call = snapshot.execute('first', {}, reason === 'cancel' ? controller.signal : undefined)
  if (reason === 'cancel') await assert.rejects(call, { name: 'AbortError' })
  else {
    const result = await call
    assert.equal(result.details.isError, true)
    assert.equal(result.details.executionUncertain, undefined)
    t.mock.restoreAll()
  }
  assert.equal(release.mock.callCount(), 0)
  assert.equal(workspace.state().paused, false)
  page.inspect = inspect
  assert.equal(lease.prepareBrowserCall!(snapshot.name, 'retry', {})?.kind, 'allow')
  assert.equal((await snapshot.execute('retry', {}, undefined)).details.isError, false)
})

for (const readable of [true, false]) test('timed out action obtains a fresh read lease without replay, readable=' + readable, async t => {
  const f = fixture()
  t.after(() => f.runtime.dispose())
  const page = f.workspace.current()!
  const inspect = page.inspect
  let dispatched = 0
  let active = false
  const expired = new AbortController()
  f.workspace.beginOperation = async signal => {
    assert.equal(active, false)
    active = true
    return { signal: dispatched ? signal : expired.signal, finish() { active = false } }
  }
  page.navigate = async () => { dispatched++; expired.abort() }
  if (!readable) page.inspect = async () => { throw new Error('loading') }
  const input = { url: 'https://example.com/orders' }
  f.prepare('navigate', 'open', input)
  f.prepare('navigate', 'queued', input)
  const result = await f.execute('navigate', 'open', input)
  assert.equal(result.details.browserWorkspaceRetained, true)
  assert.equal(result.details.executionUncertain, true)
  assert.equal(f.workspace.state().paused, false)
  assert.equal(active, false)
  assert.equal((await f.execute('navigate', 'queued', input)).details.notExecuted, true)
  const receipt = JSON.parse(result.content[0].text)
  assert.equal(!!receipt.observed, readable)
  if (!readable) {
    assert.equal(f.prepare('press_key', 'submit', { key: 'Enter' })?.kind, 'blocked')
    page.inspect = inspect
    assert.equal(f.prepare('snapshot', 'retry')?.kind, 'allow')
    assert.equal((await f.execute('snapshot', 'retry')).details.isError, false)
  }
  assert.equal(f.prepare('press_key', 'next', { key: 'Tab' })?.kind, 'allow')
  assert.equal(dispatched, 1)
})

test('an unresponsive recovery snapshot releases the operation at its deadline', { timeout: 2000 }, async t => {
  const f = fixture()
  t.after(() => f.runtime.dispose())
  const page = f.workspace.current()!
  const deadline = new AbortController()
  const timeout = AbortSignal.timeout.bind(AbortSignal)
  t.mock.method(AbortSignal, 'timeout', (ms: number) => ms === 3000 ? deadline.signal : timeout(ms))
  page.navigate = async () => { throw new Error('acknowledgement lost') }
  page.inspect = async () => {
    deadline.abort()
    return new Promise<never>(() => {})
  }
  const input = { url: 'https://example.com/orders' }
  f.prepare('navigate', 'open', input)
  const result = await f.execute('navigate', 'open', input)
  assert.equal(result.details.browserWorkspaceRetained, true)
  assert.match(result.content[0].text, /browser_snapshot/)
  assert.equal(f.workspace.state().paused, false)
})

test('browser workspace consumes one permit for the exact operation, arguments and current document', async () => {
  const f = fixture()
  assert.equal((await f.execute('snapshot', 'unprepared')).details.notExecuted, true)
  const reading = f.prepare('snapshot', 'snapshot')
  assert.equal(reading?.kind, 'allow')
  assert.equal((await f.execute('snapshot', 'snapshot')).details.isError, false)
  assert.equal(f.prepare('snapshot', 'same-doc')?.kind, 'allow')
  assert.equal((await f.execute('snapshot', 'same-doc')).details.isError, false)
  assert.equal((await f.execute('snapshot', 'same-doc')).details.notExecuted, true)

  const click = f.prepare('click', 'click', { target: 'e1' })
  assert.equal(click?.kind, 'allow')
  assert.equal((await f.execute('click', 'click', { target: 'e2' })).details.notExecuted, true)
  assert.equal(f.clicks(), 0)

  const next = f.prepare('click', 'match', { target: 'e1' })
  assert.equal(next?.kind, 'allow')
  assert.equal((await f.execute('click', 'match', { target: 'e1' })).details.isError, false)
  assert.equal(f.clicks(), 1)

  const stale = f.prepare('click', 'same-tab-change', { target: 'e1' })
  assert.equal(stale?.kind, 'allow')
  f.changeAddress('https://example.com/next')
  assert.equal((await f.execute('click', 'same-tab-change', { target: 'e1' })).details.notExecuted, true)
  assert.equal(f.clicks(), 1)
  assert.equal(f.prepare('snapshot', 'new-address')?.kind, 'allow')
})

test('visual reads require a current snapshot and execute without user consent', async () => {
  const action = 'visual_snapshot'
  const f = fixture()
  assert.equal(f.prepare(action, 'before-read')?.kind, 'blocked')
  f.prepare('snapshot', 'read')
  await f.execute('snapshot', 'read')
  assert.equal(f.prepare(action, 'extra', { fullPage: true })?.kind, 'blocked')
  for (const id of ['current', 'expired']) {
    assert.equal(f.prepare(action, id)?.kind, 'allow')
    if (id === 'expired') f.advanceDocument()
    const result = await f.execute(action, id)
    assert.equal(!!result.browserImage, id === 'current')
    assert.equal(result.details.isError, id === 'expired')
    assert.equal((await f.execute(action, id)).details.notExecuted, true)
  }
})

test('empty page reads capture the current viewport only for vision sessions', async () => {
  for (const vision of [false, true]) {
    let captures = 0
    const f = browserWorkspaceFixture(async () => { captures++; return Buffer.from([255, 216, 255, 217]) }, browserWorkspaceAllowsPage, vision)
    f.workspace.current()!.inspect = async () => ({ text: ' ', controls: [], limited: false })
    for (const [action, input] of [
      ['snapshot', {}], ['navigate', { url: 'https://example.com/page' }],
      ['extract', { container: 'body', fields: [{ key: 'value', kind: 'text' }] }],
    ] as const) {
      assert.equal(f.prepare(action, action, input)?.kind, 'allow')
      const result = await f.execute(action, action, input)
      assert.equal(result.details.isError, false)
      assert.equal(!!result.browserImage, vision)
      assert.doesNotMatch(result.content[0].text, /visualFallbackAvailable|用户确认/)
    }
    assert.equal(captures, vision ? 3 : 0)
    assert.equal(f.prepare('visual_snapshot', 'explicit')?.kind, vision ? 'allow' : 'blocked')
  }
})

test('only empty or failed DOM extraction needs an image, and a failed capture preserves the DOM result', async () => {
  const input = { container: 'main', fields: [{ key: 'value', kind: 'text' }] }
  for (const mode of ['text', 'blank', 'failure', 'protected', 'denied']) {
    let captures = 0
    const f = browserWorkspaceFixture(async () => {
      captures++
      if (mode === 'protected') throw new Error('protected')
      return Buffer.from([255, 216, 255, 217])
    }, browserWorkspaceAllowsPage, true, async () => {
      if (mode === 'failure') throw new Error('DOM unavailable')
      if (mode === 'denied') throw new BrowserWorkspacePolicyDenied('denied')
      return { found: true, rows: [{ value: mode === 'text' ? '0' : null }] }
    })
    f.prepare('extract', mode, input)
    const result = await f.execute('extract', mode, input)
    assert.equal(captures, mode === 'text' || mode === 'denied' ? 0 : 1)
    assert.equal(!!result.browserImage, mode === 'blank' || mode === 'failure')
    assert.equal(result.details.isError, mode === 'denied')
    if (mode === 'protected') assert.match(result.content[0].text, /未附图/)
  }
})

test('discard invalid, oversized or stale frames after capture', async () => {
  for (const mode of ['invalid', 'oversized', 'paused']) {
    const f = fixture(async () => {
      if (mode === 'paused') f.pause()
      return mode === 'invalid' ? Buffer.from('bad') : Buffer.concat([
        Buffer.from([255, 216]), Buffer.alloc(mode === 'oversized' ? 2097152 : 0), Buffer.from([255, 217]),
      ])
    })
    f.prepare('snapshot', 'read')
    await f.execute('snapshot', 'read')
    const admission = f.prepare('visual_snapshot', 'capture')
    assert.equal(admission?.kind, 'allow')
    const result = await f.execute('visual_snapshot', 'capture')
    assert.equal(result.details.isError, true)
    assert.equal(result.browserImage, undefined)
  }
})

test('rejects unsupported navigation before approval and preserves host policy errors', async () => {
  const f = fixture()
  for (const url of ['http://example.com', 'https://192.168.1.1', 'https://localhost', 'https://intranet', 'https://[::1]']) {
    const admission = f.prepare('navigate', url, { url })
    assert.equal(admission?.kind, 'blocked')
    assert.match(admission.reason, /公网 HTTPS/)
  }
  const page = f.workspace.current()!
  page.navigate = async () => { throw new BrowserWorkspacePolicyDenied('目标地址被网络策略拒绝。') }
  const permission = f.prepare('navigate', 'denied', { url: 'https://example.com' })
  assert.equal(permission?.kind, 'allow')
  const result = await f.execute('navigate', 'denied', { url: 'https://example.com' })
  assert.equal(result.details.notExecuted, true)
  assert.match(result.content[0]!.text, /目标地址被网络策略拒绝/)
})

test('a JSON 429 response stops further requests without pausing the browser for review', async () => {
  const f = fixture()
  let requests = 0
  f.workspace.current()!.navigate = async () => { requests++; throw new BrowserWorkspaceDataResponse(429) }
  for (const id of ['limited', 'next']) {
    const input = { url: 'https://example.com/' + id }
    f.prepare('navigate', id, input)
    const result = await f.execute('navigate', id, input)
    assert.equal(result.details.browserRateLimit?.trigger, 'http-429')
    assert.equal(result.details.browserWorkspaceRetained, undefined)
    assert.equal(result.browserImage, undefined)
  }
  assert.equal(requests, 1)
})

test('navigation returns one snapshot for same-origin and same-site HTTPS redirects', async () => {
  for (const [from, to] of [
    ['https://example.com/path', 'https://example.com/path/?ref=site'],
    ['https://example.com', 'https://www.example.com/'],
    ['https://mms.example.com/cashier/payment-bills', 'https://cashier.example.com/bills?from=merchant&next=%2Freports'],
  ]) {
    const f = fixture()
    f.workspace.current()!.navigate = async url => { assert.equal(url, new URL(from).href); f.changeAddress(to); f.advanceDocument() }
    const admission = f.prepare('navigate', 'normalized', { url: from })
    assert.equal(admission?.kind, 'allow')
    const result = await f.execute('navigate', 'normalized', { url: from })
    assert.equal(f.workspace.current()!.url, to)
    assert.equal(result.details.isError, false)
    assert.equal(JSON.parse(result.content[0]!.text).source, 'untrusted-web-page')
    assert.equal(f.prepare('snapshot', 'already-read')?.kind, 'allow')
  }
  for (const to of ['https://other.example.com.invalid', 'https://example.net', 'https://example.com:8443', 'http://example.com']) {
    assert.equal(browserWorkspaceAllowsRedirect('https://example.com', to), false)
  }
  assert.equal(browserWorkspaceAllowsRedirect('https://co.uk', 'https://www.co.uk'), false)
  assert.equal(browserWorkspaceAllowsRedirect('https://github.io', 'https://www.github.io'), false)
  assert.equal(browserWorkspaceAllowsRedirect('https://example.co.uk', 'https://www.example.co.uk'), true)
  assert.match(browserWorkspaceLoadError(-105), /DNS/)
  assert.match(browserWorkspaceLoadError(-202), /证书/)
  assert.match(browserWorkspaceLoadError(-118), /超时/)
  assert.match(browserWorkspaceLoadError(-20), /策略/)
})

test('handoff and a new turn revoke references while subsequent reads execute directly', async () => {
  const f = fixture()
  const grant = f.prepare('snapshot', 'initial')
  assert.equal(grant?.kind, 'allow')
  await f.execute('snapshot', 'initial')
  const handoff = { mode: 'visible', purpose: 'handoff' }
  assert.equal(f.prepare('set_mode', 'handoff', handoff)?.kind, 'allow')
  assert.equal((await f.execute('set_mode', 'handoff', handoff)).details.isError, false)
  assert.equal(f.prepare('click', 'stale-reference', { target: 'e1' })?.kind, 'blocked')
  const renewed = f.prepare('snapshot', 'post-handoff')
  assert.equal(renewed?.kind, 'allow')
  assert.equal((await f.execute('snapshot', 'post-handoff')).details.isError, false)
  const pending = f.prepare('snapshot', 'previous-turn')
  assert.equal(pending?.kind, 'allow')
  f.runtime.beginBrowserLease?.()
  assert.equal((await f.execute('snapshot', 'previous-turn')).details.notExecuted, true)
  assert.equal(f.prepare('snapshot', 'new-turn')?.kind, 'allow')
})

test('browser workspace tools execute directly without requesting approval', async () => {
  const f = fixture()
  const handlers: Array<(event: ToolCallEvent) => Promise<ToolCallEventResult>> = []
  const confirmations: unknown[] = []
  const config: PiAgentSessionConfig = {
    runId: 'run', modelId: 'model', gatewayUrl: 'https://example.com/v1', workspaceDir: 'C:/work',
    agentDir: 'C:/work/agent', sessionDir: 'C:/work/session', getAccessToken: async () => '',
    toolPolicy: { preset: 'full-local', approvalMode: 'auto-approve', workspaceDir: 'C:/work', commandPolicy: 'disabled',
      allowedTools: [], allowedPaths: [], deniedPaths: [] },
    authorizeTool: async request => { confirmations.push(request); return false },
  }
  const api = {
    registerTool: () => undefined,
    getActiveTools: () => f.runtime.tools.map(tool => tool.name),
    on: (event: string, callback: (event: ToolCallEvent) => Promise<ToolCallEventResult>) => {
      if (event === 'tool_call') handlers.push(callback)
    },
  } as unknown as ExtensionAPI
  for (const extension of buildExtensions(config, f.runtime)) await extension(api)
  assert.equal(handlers.length, 1)
  f.prepare('snapshot', 'references')
  await f.execute('snapshot', 'references')
  for (const [action, input] of [
    ['navigate', { url: 'https://example.com/page' }], ['snapshot', {}], ['scroll', { container: 'body' }],
    ['extract', { container: 'body', fields: [{ key: 'text', kind: 'text' }] }],
    ['click', { target: 'e1' }], ['type', { target: 'e1', text: 'Example' }],
    ['fill_form', { fields: [{ name: 'Name', target: 'e1', type: 'textbox', value: 'Example' }] }],
    ['select_option', { target: 'e1', values: ['example'] }], ['press_key', { key: 'Tab' }],
    ['take_screenshot', {}], ['tabs', { action: 'list' }], ['tabs', { action: 'new' }],
    ['tabs', { action: 'select', index: 0 }], ['tabs', { action: 'close', index: 0 }], ['close', {}],
    ['wait_for', { time: 0 }], ['navigate_back', {}],
  ] as const) {
    const event = { type: 'tool_call', toolName: name(action), toolCallId: JSON.stringify([action, input]), input } as unknown as ToolCallEvent
    assert.equal((await handlers[0]!(event))?.block, false, action)
  }
  assert.deepEqual(confirmations, [])
})

test('history trims old controls without mutating tool identities, evidence or the latest snapshot', () => {
  const view = { source: 'untrusted-web-page', text: 'order', detailText: 'detail', controls: [{ ref: 'e1', label: 'Next' }] }
  const messages = ['first', 'last'].map(toolCallId => ({ role: 'toolResult' as const, toolCallId,
    toolName: name('snapshot'), isError: false, timestamp: 1,
    content: [{ type: 'text' as const, text: JSON.stringify(view) }] }))
  const compact = compactBrowserHistory(messages)
  assert.equal(compact[1], messages[1])
  assert.equal(messages[0].content[0].text, JSON.stringify(view))
  const first = compact[0]
  assert.ok(first.role === 'toolResult' && first.content[0].type === 'text')
  assert.equal(first.toolCallId, 'first')
  assert.deepEqual(JSON.parse(first.content[0].text), { source: view.source, text: view.text, detailText: view.detailText, previousControlCount: 1 })
})

test('browser-only continuations defer unrelated schemas until tab listing, download or other tool use', () => {
  const tools = [name('tabs'), name('click'), 'create_scheduled_task', 'media_generate_image', 'run_python', 'read']
    .map(name => ({ name, description: 'description' }))
  const result = (toolName: string) => ({ role: 'toolResult' as const, toolCallId: '1', toolName, isError: false,
    timestamp: 1, content: [{ type: 'text' as const, text: '{}' }] })
  const click = result(name('click'))
  const projected = browserContinuationTools([click], tools)!
  assert.deepEqual(projected.map(tool => tool.name), [name('tabs'), name('click'), 'run_python', 'read'])
  assert.match(projected[0].description, /create_scheduled_task/)
  assert.equal(tools[0].description, 'description')
  assert.equal(browserContinuationTools([], tools), tools)
  for (const n of [name('tabs'), name('download'), 'read']) {
    assert.equal(browserContinuationTools([result(n), click], tools), tools)
  }
  assert.equal(browserContinuationTools([click, { role: 'user', content: 'next', timestamp: 2 }], tools), tools)
})

test('identical bodies are omitted only for the same URL and only on the inference copy', () => {
  const text = 'abc'.repeat(400)
  const messages = ['a', 'b', 'a'].map((url, index) => ({ role: 'toolResult' as const, toolCallId: String(index),
    toolName: name('click'), isError: index === 2, timestamp: 1, content: [{ type: 'text' as const,
      text: JSON.stringify({ observed: { source: 'untrusted-web-page', url, text, controls: [], detailText: 'unique' } }) }] }))
  const [first, second, last] = compactBrowserHistory(messages)
  assert.ok(first.role === 'toolResult' && first.content[0].type === 'text')
  assert.equal(JSON.parse(first.content[0].text).observed.repeatedPageText, true)
  assert.equal(JSON.parse(first.content[0].text).observed.detailText, 'unique')
  assert.ok(!first.content[0].text.includes(text))
  assert.ok(messages[0].content[0].text.includes(text))
  assert.equal(second, messages[1])
  assert.equal(last, messages[2])
})

test('scheduled sequence stops on a login challenge after a click and records it once', async t => {
  const blocked: string[] = []
  const f = browserWorkspaceFixture(undefined, browserWorkspaceAllowsPage, false, undefined, {
    async issue() { return undefined }, async submit(_tool, _operation, _signal, invoke) { return invoke() },
    async recordBlocked(_tool, reason) { blocked.push(reason) },
  })
  t.after(() => f.runtime.dispose())
  const page = f.workspace.current()!
  const inspect = page.inspect
  page.inspect = async input => input.action === 'authentication' ? f.clicks() > 0 : inspect(input)
  f.prepare('snapshot', 'initial')
  await f.execute('snapshot', 'initial')
  const input = { steps: [{ label: 'Next' }, { label: 'Next' }] }
  assert.equal(f.prepare('click_sequence', 'denied', { ...input, resultContainer: 'main' })?.kind, 'blocked')
  assert.equal(f.prepare('click_sequence', 'run', input)?.kind, 'allow')
  const result = await f.execute('click_sequence', 'run', input)
  assert.equal(result.details.websiteAuthenticationRequired, true)
  assert.equal(result.details.browserTiming?.steps, 1)
  assert.equal(f.clicks(), 1)
  assert.deepEqual(blocked, ['website-authentication-required'])
  assert.equal(f.prepare('snapshot', 'after')?.kind, 'blocked')
})

for (const approved of [true, false]) test(`manual schedule login after a click does not replay it (approved=${approved})`, async t => {
  const blocked: string[] = []
  const f = browserWorkspaceFixture(undefined, browserWorkspaceAllowsPage, false, undefined, {
    async issue() { return undefined }, async submit(_tool, _operation, _signal, invoke) { return invoke() },
    async recordBlocked(_tool, reason) { blocked.push(reason) },
  })
  t.after(() => f.runtime.dispose())
  const page = f.workspace.current()!
  const inspect = page.inspect
  let logins = 0
  f.workspace.waitForLogin = async () => { logins++; return approved }
  page.inspect = async input => input.action === 'authentication' ? f.clicks() > 0 && !logins : inspect(input)
  f.prepare('snapshot', 'initial')
  await f.execute('snapshot', 'initial')
  const input = { steps: [{ label: 'Next' }, { label: 'Next' }] }
  f.prepare('click_sequence', 'run', input)
  const result = await f.execute('click_sequence', 'run', input)
  assert.equal(logins, 1)
  assert.equal(f.clicks(), 1)
  assert.equal(!!result.details.websiteAuthenticationRequired, !approved)
  assert.deepEqual(blocked, approved ? [] : ['website-authentication-required'])
  if (approved) assert.match(JSON.stringify(result.content), /loginVerified/)
})

test('batch extracts overlap on one page, preserve order and isolate a failed region', async t => {
  let calls = 0
  let releaseGate!: () => void
  const gate = new Promise<void>(resolve => { releaseGate = resolve })
  const f = browserWorkspaceFixture(undefined, browserWorkspaceAllowsPage, false, async () => {
    const index = ++calls
    if (index === 1) await gate
    if (index === 2) { releaseGate(); throw new Error('invalid selector') }
    return { found: true, rows: [{ value: String(index) }] }
  })
  t.after(() => f.runtime.dispose())
  const queries = ['main', 'aside', 'footer'].map(container => ({ container, fields: [{ kind: 'text', key: 'value' }] }))
  assert.equal(f.prepare('extract_batch', 'big', { queries: [...queries, ...queries] })?.kind, 'blocked')
  assert.equal(f.prepare('extract_batch', 'read', { queries })?.kind, 'allow')
  const result = await f.execute('extract_batch', 'read', { queries })
  const { results } = JSON.parse(result.content[0].text)
  assert.equal(results[0].rows[0].value, '1')
  assert.ok(results[1].error)
  assert.equal(results[2].rows[0].value, '3')
})

test('unchanged actions trigger a route change and block replay while allowing observation', async t => {
  const f = fixture()
  t.after(() => f.runtime.dispose())
  f.prepare('snapshot', 'start')
  await f.execute('snapshot', 'start')
  const input = { target: 'e1' }
  for (const id of ['1','2','3']) {
    assert.equal(f.prepare('click', id, input)?.kind, 'allow')
    const result = await f.execute('click', id, input)
    assert.equal(!!JSON.parse(result.content[0].text).stuck, id === '3')
  }
  assert.equal(f.prepare('click', '4', input)?.kind, 'blocked')
  assert.equal(f.prepare('snapshot', 'observe')?.kind, 'allow')
  assert.equal(f.clicks(), 3)
})

test('alternating states stop the repeated route but keep a new action and inspection available', async t => {
  const f = browserWorkspaceFixture(undefined, undefined, false)
  t.after(() => f.runtime.dispose())
  const page = f.workspace.current()!
  const inspect = page.inspect
  page.inspect = async action => action.action === 'snapshot' ? {
    text: f.clicks() % 2 ? 'expanded' : 'collapsed', limited: false,
    controls: ['First', 'Second', 'Other'].map(label => ({ label, role: 'button' })),
  } : inspect(action)
  f.prepare('snapshot', 'initial')
  await f.execute('snapshot', 'initial')
  for (const [i, target] of ['e1', 'e2', 'e1'].entries()) {
    const id = String(i)
    assert.equal(f.prepare('click', id, { target })?.kind, 'allow')
    const result = JSON.parse((await f.execute('click', id, { target })).content[0].text)
    assert.equal(!!result.stuck, i === 2)
    if (result.stuck) assert.doesNotMatch(result.changeRoute, /截图/)
  }
  assert.equal(f.prepare('click', 'again', { target: 'e2', element: 'Second' })?.kind, 'blocked')
  assert.equal(f.prepare('snapshot', 'observe')?.kind, 'allow')
  assert.equal(f.prepare('click', 'other', { target: 'e3' })?.kind, 'allow')
  await f.execute('click', 'other', { target: 'e3' })
  assert.equal(f.prepare('click', 'after', { target: 'e1' })?.kind, 'allow')
})

test('sequence stops after a missing second target and never reuses its permit', async t => {
  const f = fixture()
  t.after(() => f.runtime.dispose())
  const input = { steps: [{ label: 'Next' }, { label: 'Missing' }] }
  assert.equal(f.prepare('click_sequence', 'early', input)?.kind, 'blocked')
  f.prepare('snapshot', 'initial')
  await f.execute('snapshot', 'initial')
  assert.equal(f.prepare('click_sequence', 'run', input)?.kind, 'allow')
  const result = await f.execute('click_sequence', 'run', input)
  assert.equal(result.details.isError, true)
  assert.equal(result.details.notExecuted, undefined)
  assert.equal(JSON.parse(result.content[0].text).completedSteps, 1)
  assert.ok(JSON.parse(result.content[0].text).observed.controls.length)
  assert.equal(JSON.parse(result.content[0].text).reason, 'not_found')
  assert.equal((await f.execute('click_sequence', 'run', input)).details.notExecuted, true)
  assert.equal(f.clicks(), 1)
})

test('an uncertain second click stops the sequence and reports partial progress without replay', async t => {
  const f = fixture()
  t.after(() => f.runtime.dispose())
  f.prepare('snapshot', 'initial')
  await f.execute('snapshot', 'initial')
  f.loseClickReceipt(2)
  const input = { steps: [{ label: 'Next' }, { label: 'Next' }, { label: 'Next' }] }
  assert.equal(f.prepare('click_sequence', 'run', input)?.kind, 'allow')
  const result = await f.execute('click_sequence', 'run', input)
  assert.equal(result.details.executionUncertain, true)
  assert.equal(result.details.browserWorkspaceRetained, true)
  const receipt = JSON.parse(result.content[0].text)
  assert.equal(receipt.completedSteps, 1)
  assert.equal(receipt.uncertainStep, 2)
  assert.ok(receipt.observed)
  assert.equal(f.clicks(), 2)
})

test('batch extraction discards stale results if the active page changes', async t => {
  const f = browserWorkspaceFixture(undefined, browserWorkspaceAllowsPage, false, async (): Promise<unknown> => {
    f.advanceDocument()
    return { found: true, rows: [{ value: 'stale data' }] }
  })
  t.after(() => f.runtime.dispose())
  const input = { queries: ['main', 'aside'].map(container => ({ container, fields: [{ kind: 'text', key: 'value' }] })) }
  f.prepare('extract_batch', 'read', input)
  const result = await f.execute('extract_batch', 'read', input)
  assert.equal(result.details.isError, true)
  assert.doesNotMatch(result.content[0].text, /stale data/)
})

test('manual pause blocks calls and resuming invalidates calls prepared before takeover', async () => {
  const f = fixture()
  f.prepare('snapshot', 'initial')
  await f.execute('snapshot', 'initial')
  assert.equal(f.prepare('click', 'before-pause', { target: 'e1' })?.kind, 'allow')
  f.pause()
  assert.equal(f.prepare('snapshot', 'during-pause')?.kind, 'blocked')
  assert.equal(f.prepare('set_mode', 'model-cannot-resume', { mode: 'visible', purpose: 'handoff' })?.kind, 'blocked')
  f.resume()
  assert.equal((await f.execute('click', 'before-pause', { target: 'e1' })).details.notExecuted, true)
  assert.equal(f.prepare('click', 'old-reference', { target: 'e1' })?.kind, 'blocked')
  assert.equal(f.prepare('snapshot', 'after-resume')?.kind, 'allow')
  assert.equal((await f.execute('snapshot', 'after-resume')).details.isError, false)
})

test('cancelling set_mode handoff returns browserSessionClosed cleanly even after workspace release throws on current()', async t => {
  const f = fixture()
  let released = false
  const closedWorkspace = {
    ...f.workspace,
    current: () => {
      if (released) throw new Error('浏览器会话已结束。')
      return f.workspace.current()
    },
    release: () => { released = true },
  }
  const runtime = createEmbeddedBrowserRuntime(closedWorkspace, async () => false)
  t.after(() => runtime.dispose())
  const toolName = name('set_mode')
  const input = { mode: 'visible', purpose: 'handoff' }
  assert.equal(runtime.prepareBrowserCall!(toolName, 'cancel-1', input, { vision: false })?.kind, 'allow')
  const result = await runtime.tools.find(tool => tool.name === toolName)!.execute('cancel-1', input, undefined)
  assert.equal(released, true)
  assert.equal(result.details.isError, true)
  assert.equal(result.details.browserSessionClosed, true)
})
