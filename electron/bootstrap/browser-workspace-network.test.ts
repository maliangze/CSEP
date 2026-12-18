import * as assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Session } from 'electron'
import { browserWorkspaceAllowsFrame, browserWorkspaceAllowsPage, installBrowserWorkspaceNetworkGuard, validateBrowserFixtureOrigin } from './browser-workspace-network'

test('accepts public HTTPS pages and permits only an exact, injected loopback test origin', () => {
  const fixture = validateBrowserFixtureOrigin('http://127.0.0.1:12345')
  assert.throws(() => validateBrowserFixtureOrigin('http://example.org:12345'))
  assert.equal(browserWorkspaceAllowsPage('https://www.example.org/account'), true)
  for (const address of ['http://example.org', 'https://local.test', 'https://intranet', 'https://127.0.0.1',
    'https://192.168.100.1', 'https://[::1]', 'https://user:secret@example.org', 'file:///tmp/document']) {
    assert.equal(browserWorkspaceAllowsPage(address, fixture), false)
  }
  assert.equal(browserWorkspaceAllowsPage('http://127.0.0.1:12345/fixture', fixture), true)
  assert.equal(browserWorkspaceAllowsPage('http://127.0.0.1:12346/fixture', fixture), false)
  assert.equal(browserWorkspaceAllowsFrame('about:srcdoc', false), true)
  assert.equal(browserWorkspaceAllowsFrame('blob:https://example.org/mock', false), true)
  assert.equal(browserWorkspaceAllowsFrame('blob:https://example.org/mock', true), false)
})

test('checks public DNS endpoints for every outgoing domain and revokes an idle partition', async () => {
  let enabled = true
  let listener: ((request: { url: string; resourceType: string; webContentsId?: number }, reply: (result: { cancel?: boolean }) => void) => void) | undefined
  let headers!: (request: { resourceType: string; responseHeaders: Record<string, string[]>; statusCode: number; webContentsId: number },
    callback: (result: { cancel?: boolean }) => void) => void
  let queries = 0
  const endpoints = new Map([
    ['example.org', ['93.184.216.34', '2606:4700:4700::1111']],
    ['private.example.org', ['192.168.100.1']],
    ['mixed.example.org', ['93.184.216.34', 'fc00::1']],
  ])
  const session = {
    resolveHost: async (hostname: string) => {
      queries++
      return { endpoints: (endpoints.get(hostname) ?? []).map(address => ({ address })) }
    },
    webRequest: {
      onBeforeRequest(callback: typeof listener) { listener = callback },
      onHeadersReceived(callback: typeof headers) { headers = callback },
    },
  } as unknown as Session
  const messages: Array<{ id: number; message: string }> = []
  installBrowserWorkspaceNetworkGuard(session, () => enabled, 'http://127.0.0.1:12345', (id, message) => messages.push({ id, message }))
  assert.ok(listener)
  const allowed = (url: string, resourceType = 'subFrame') =>
    new Promise<boolean>(resolve => listener!({ url, resourceType, webContentsId: 7 }, ({ cancel }) => resolve(cancel !== true)))
  assert.deepEqual(await Promise.all([allowed('https://example.org/'), allowed('https://example.org/icon', 'image')]), [true, true])
  assert.equal(queries, 1)
  assert.equal(await allowed('https://example.org/api/docs?format=json', 'mainFrame'), true)
  const blocked = (mime: string, resourceType = 'mainFrame', statusCode = 200) =>
    new Promise<boolean>(resolve => headers({ resourceType, statusCode, webContentsId: 7, responseHeaders: { 'CONTENT-type': [mime] } },
      result => resolve(result.cancel === true)))
  assert.equal(await blocked('application/json; charset=utf-8'), true)
  assert.equal(await blocked('application/problem+json'), true)
  assert.equal(await blocked('application/json', 'xhr'), false)
  assert.equal(await blocked('application/json', 'mainFrame', 302), false)
  assert.equal(await blocked('text/html'), false)
  assert.equal(await allowed('https://private.example.org/script', 'script'), false)
  assert.equal(await allowed('wss://mixed.example.org/stream', 'webSocket'), false)
  assert.equal(await allowed('http://example.org/redirect', 'mainFrame'), false)
  assert.equal(await allowed('http://127.0.0.1:12345/fixture'), true)
  assert.equal(await allowed('http://127.0.0.1:12346/other'), false)
  assert.equal(await allowed('https://private.example.org/', 'mainFrame'), false)
  assert.deepEqual(messages.at(-1)?.id, 7)
  assert.match(messages.at(-1)!.message, /内网或保留地址/)
  assert.equal(await allowed('https://unresolved.example.org/', 'mainFrame'), false)
  assert.match(messages.at(-1)!.message, /域名解析失败/)
  const request = allowed('https://example.org/page')
  enabled = false
  assert.equal(await request, false)
  assert.equal(await allowed('http://127.0.0.1:12345/fixture'), false)
})
