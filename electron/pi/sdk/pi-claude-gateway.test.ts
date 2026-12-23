import { createServer } from 'node:http'
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { it } from 'node:test'
import * as assert from 'node:assert/strict'
import { SessionManager } from '@earendil-works/pi-coding-agent'
import { config as commonConfig } from '../../common/config'
import {
  flushGatewayProtocolCache,
  loadGatewayProtocolConfig,
  prefixProtocolChain,
  recordVerifiedGatewayProtocol,
  resetGatewayProtocolConfig,
  resolveGatewayProtocol,
  resolveGatewayProtocolPlan,
} from '../../common/gateway-protocol-config'
import { endResponse, writeResponseDelta } from '../../../scripts/responses-test-fixture'
import { guardGatewayResponse, isProtocolUnsupportedFailure, type GatewayResponseFailure } from './gateway-response'
import { normalizeChatCompletionsPayload } from './chat-completions'
import { PiCodingAgentAdapter } from './pi-coding-agent-adapter'
import { CURRENT_TIME_TOOL_NAME } from './pi-current-time'
import type { ModelTraceEntry } from '../../domain/model-trace'
import type { PiAgentSession, PlanSubmission } from './pi-agent-runtime'

const start = { type: 'message_start', message: { id: 'msg_fixture', type: 'message', role: 'assistant',
  model: 'claude-sonnet-fixture', content: [], stop_reason: null, usage: { input_tokens: 16, output_tokens: 0 } } }
const end = (reason: string) => [
  { type: 'content_block_stop', index: 0 },
  { type: 'message_delta', delta: { stop_reason: reason }, usage: { output_tokens: 5 } },
  { type: 'message_stop' },
]
const textFrames = [
  start,
  { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
  { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Claude 完成' } },
  ...end('end_turn'),
]
const sse = (frames: readonly Record<string, unknown>[]) => frames.map(frame => `data: ${JSON.stringify(frame)}\n\n`).join('')

function chatTextSse(text: string, model = 'deepseek-v4-flash'): string {
  const frames = [
    { id: 'chatcmpl_1', object: 'chat.completion.chunk', created: 1, model, choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }] },
    { id: 'chatcmpl_1', object: 'chat.completion.chunk', created: 1, model, choices: [{ index: 0, delta: { content: text }, finish_reason: null }] },
    { id: 'chatcmpl_1', object: 'chat.completion.chunk', created: 1, model, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
    { id: 'chatcmpl_1', object: 'chat.completion.chunk', created: 1, model, choices: [], usage: { prompt_tokens: 14, completion_tokens: 6, total_tokens: 20 } },
  ]
  return `${sse(frames)}data: [DONE]\n\n`
}

function chatToolSse(id: string, name: string, args: string, model = 'deepseek-v4-flash'): string {
  const frames = [
    { id: 'chatcmpl_tool', object: 'chat.completion.chunk', created: 1, model,
      choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, id, type: 'function', function: { name, arguments: '' } }] }, finish_reason: null }] },
    { id: 'chatcmpl_tool', object: 'chat.completion.chunk', created: 1, model,
      choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: args } }] }, finish_reason: null }] },
    { id: 'chatcmpl_tool', object: 'chat.completion.chunk', created: 1, model,
      choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] },
    { id: 'chatcmpl_tool', object: 'chat.completion.chunk', created: 1, model,
      choices: [], usage: { prompt_tokens: 18, completion_tokens: 9, total_tokens: 27 } },
  ]
  return `${sse(frames)}data: [DONE]\n\n`
}

it('resolves 3-tier protocol routing: explicit config > TTL cache > prefix defaults', async t => {
  const root = await mkdtemp(join(tmpdir(), 'csep-model-protocols-'))
  t.after(async () => {
    resetGatewayProtocolConfig()
    await rm(root, { recursive: true, force: true })
  })

  // Without loadGatewayProtocolConfig (standalone Pi harness), defaults to responses.
  resetGatewayProtocolConfig()
  assert.deepEqual(resolveGatewayProtocol('deepseek-v4-flash'), { protocol: 'responses' })

  // With Electron startup initialized (no file), prefix heuristic determines default chain.
  await loadGatewayProtocolConfig(root)
  assert.deepEqual(prefixProtocolChain('gpt-6-luna'), ['responses', 'chat/completions'])
  assert.deepEqual(prefixProtocolChain('o3-mini'), ['responses', 'chat/completions'])
  assert.deepEqual(prefixProtocolChain('codex-mini'), ['responses', 'chat/completions'])
  assert.deepEqual(prefixProtocolChain('openai/gpt-6-sol'), ['responses', 'chat/completions'])
  assert.deepEqual(prefixProtocolChain('claude-sonnet-4'), ['messages', 'chat/completions'])
  assert.deepEqual(prefixProtocolChain('anthropic/claude-opus-4'), ['messages', 'chat/completions'])
  assert.deepEqual(prefixProtocolChain('deepseek-v4-flash'), ['chat/completions', 'messages'])
  assert.deepEqual(prefixProtocolChain('gemini-3.5-flash'), ['chat/completions', 'messages'])
  assert.deepEqual(prefixProtocolChain('qwen-max'), ['chat/completions', 'messages'])

  assert.deepEqual(resolveGatewayProtocolPlan('gpt-test').routes.map(r => r.protocol), ['responses', 'chat/completions'])
  assert.deepEqual(resolveGatewayProtocolPlan('claude-test').routes.map(r => r.protocol), ['messages', 'chat/completions'])
  assert.deepEqual(resolveGatewayProtocolPlan('deepseek-v4.1-flash').routes.map(r => r.protocol), ['chat/completions', 'messages'])

  // Tier 2: Verified TTL cache promotes cached protocol and persists across reloads.
  const gw = 'http://127.0.0.1:3001/api/gateway/v1'
  const baseTime = 1_700_000_000_000
  const plan0 = resolveGatewayProtocolPlan('deepseek-v4.1-flash', { gatewayUrl: gw, enterpriseId: 'ent-a', now: baseTime })
  assert.equal(plan0.source, 'prefix')
  assert.ok(plan0.cacheKey)
  recordVerifiedGatewayProtocol(plan0.cacheKey, 'messages', baseTime)
  await flushGatewayProtocolCache()

  await loadGatewayProtocolConfig(root, baseTime + 1000)
  const cachedPlan = resolveGatewayProtocolPlan('deepseek-v4.1-flash', { gatewayUrl: gw, enterpriseId: 'ent-a', now: baseTime + 1000 })
  assert.equal(cachedPlan.source, 'cache')
  assert.deepEqual(cachedPlan.routes.map(r => r.protocol), ['messages', 'chat/completions'])
  // Different enterprise is isolated from ent-a's cached protocol.
  const otherEntPlan = resolveGatewayProtocolPlan('deepseek-v4.1-flash', { gatewayUrl: gw, enterpriseId: 'ent-b', now: baseTime + 1000 })
  assert.equal(otherEntPlan.source, 'prefix')
  assert.deepEqual(otherEntPlan.routes.map(r => r.protocol), ['chat/completions', 'messages'])
  // Expired cache falls back to prefix order.
  const expiredPlan = resolveGatewayProtocolPlan('deepseek-v4.1-flash', { gatewayUrl: gw, enterpriseId: 'ent-a', now: baseTime + 3 * 60 * 60 * 1000 })
  assert.equal(expiredPlan.source, 'prefix')

  // Tier 1b: Explicit gateway-protocols.json overrides cache & prefix (exact case-sensitive).
  const file = join(root, 'gateway-protocols.json')
  await writeFile(file, '\uFEFF' + JSON.stringify({
    modelProtocols: {
      'custom-resp': 'responses',
      'deepseek-v4-flash': 'messages',
      'gpt-chat-only': 'chat/completions',
    },
    messagesMaxTokens: 1024,
  }))
  await loadGatewayProtocolConfig(root, baseTime + 2000)
  assert.deepEqual(resolveGatewayProtocol('custom-resp'), { protocol: 'responses' })
  assert.deepEqual(resolveGatewayProtocol('deepseek-v4-flash'), { protocol: 'messages', maxTokens: 1024 })
  assert.deepEqual(resolveGatewayProtocol('DEEPSEEK-v4-flash'), { protocol: 'chat/completions' })
  assert.deepEqual(resolveGatewayProtocol('gpt-chat-only'), { protocol: 'chat/completions' })

  // Tier 1a: SEP server-supplied protocol beats even local file config.
  const serverPlan = resolveGatewayProtocolPlan('gpt-chat-only', { serverProtocols: ['responses', 'chat/completions'] })
  assert.equal(serverPlan.source, 'server')
  assert.deepEqual(serverPlan.routes.map(r => r.protocol), ['responses', 'chat/completions'])

  // Invalid config file (wildcards / zero maxTokens) is ignored safely and falls back to defaults.
  await writeFile(file, JSON.stringify({ modelProtocols: { 'gpt-*': 'responses' }, messagesMaxTokens: 0 }))
  await loadGatewayProtocolConfig(root)
  assert.deepEqual(resolveGatewayProtocol('claude-sonnet-4'), { protocol: 'messages', maxTokens: commonConfig.MESSAGES_MAX_TOKENS })
})

it('hardens gateway-protocol-cache.json against oversized files, excess entries, prototype keys, and rename failure', async t => {
  const root = await mkdtemp(join(tmpdir(), 'csep-cache-hardening-'))
  t.after(async () => {
    await flushGatewayProtocolCache()
    resetGatewayProtocolConfig()
    await rm(root, { recursive: true, force: true })
  })

  const gw = 'http://127.0.0.1:3001/api/gateway/v1'
  const baseTime = 1_700_000_000_000
  const cacheFile = join(root, 'gateway-protocol-cache.json')

  // 1. Oversized cache file (> 256 KiB) is rejected safely without polluting memory.
  await writeFile(cacheFile, JSON.stringify({
    version: 1,
    entries: { [`${gw}|ent-a|deepseek-v4-flash`]: { protocol: 'messages', expiresAt: baseTime + 60_000 } },
    padding: 'x'.repeat(300 * 1024),
  }))
  await loadGatewayProtocolConfig(root, baseTime)
  assert.equal(resolveGatewayProtocolPlan('deepseek-v4-flash', { gatewayUrl: gw, enterpriseId: 'ent-a', now: baseTime }).source, 'prefix')

  // 2. Excess entry count (> 256) is rejected safely.
  const tooMany: Record<string, { protocol: 'messages'; expiresAt: number }> = {}
  for (let i = 0; i < 257; i++) {
    tooMany[`${gw}|ent-a|model-${i}`] = { protocol: 'messages', expiresAt: baseTime + 60_000 }
  }
  await writeFile(cacheFile, JSON.stringify({ version: 1, entries: tooMany }))
  await loadGatewayProtocolConfig(root, baseTime)
  assert.equal(resolveGatewayProtocolPlan('model-0', { gatewayUrl: gw, enterpriseId: 'ent-a', now: baseTime }).source, 'prefix')

  // 3. Prototype-pollution key in cache file is rejected safely.
  await writeFile(cacheFile, `{"version":1,"entries":{"__proto__":{"protocol":"responses","expiresAt":${baseTime + 60_000}},"${gw}|ent-a|deepseek-v4-flash":{"protocol":"messages","expiresAt":${baseTime + 60_000}}}}`)
  await loadGatewayProtocolConfig(root, baseTime)
  assert.equal(resolveGatewayProtocolPlan('deepseek-v4-flash', { gatewayUrl: gw, enterpriseId: 'ent-a', now: baseTime }).source, 'prefix')
  assert.equal(({} as Record<string, unknown>).protocol, undefined)

  // 4. Far-future expiresAt is clamped to now + cacheTtlMs.
  await writeFile(cacheFile, JSON.stringify({
    version: 1,
    entries: { [`${gw}|ent-a|deepseek-v4-flash`]: { protocol: 'messages', expiresAt: baseTime + 365 * 24 * 60 * 60 * 1000 } },
  }))
  await loadGatewayProtocolConfig(root, baseTime)
  assert.equal(resolveGatewayProtocolPlan('deepseek-v4-flash', { gatewayUrl: gw, enterpriseId: 'ent-a', now: baseTime + 60_000 }).source, 'cache')
  assert.equal(resolveGatewayProtocolPlan('deepseek-v4-flash', { gatewayUrl: gw, enterpriseId: 'ent-a', now: baseTime + 3 * 60 * 60 * 1000 }).source, 'prefix')

  // 5. Same-millisecond rapid writes do not collide and leave no .tmp files behind.
  await rm(cacheFile, { force: true })
  await loadGatewayProtocolConfig(root, baseTime)
  for (let i = 0; i < 10; i++) {
    const plan = resolveGatewayProtocolPlan(`deepseek-burst-${i}`, { gatewayUrl: gw, enterpriseId: 'ent-a', now: baseTime })
    recordVerifiedGatewayProtocol(plan.cacheKey, 'messages', baseTime)
  }
  await flushGatewayProtocolCache()
  const filesAfterBurst = await readdir(root)
  assert.ok(filesAfterBurst.includes('gateway-protocol-cache.json'))
  assert.deepEqual(filesAfterBurst.filter(name => name.endsWith('.tmp')), [])

  // 6. Rename failure (cache path obstructed by a directory) cleans up leftover .tmp files.
  const obstructedDir = join(root, 'obstructed')
  await mkdir(join(obstructedDir, 'gateway-protocol-cache.json'), { recursive: true })
  await loadGatewayProtocolConfig(obstructedDir, baseTime)
  const blockedPlan = resolveGatewayProtocolPlan('deepseek-v4-flash', { gatewayUrl: gw, enterpriseId: 'ent-a', now: baseTime })
  recordVerifiedGatewayProtocol(blockedPlan.cacheKey, 'messages', baseTime)
  await flushGatewayProtocolCache()
  const filesAfterFail = await readdir(obstructedDir)
  assert.deepEqual(filesAfterFail.filter(name => name.endsWith('.tmp')), [])
})

it('uses native Messages with Bearer auth, image input, legacy history, tool results and usage', { timeout: 20000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'csep-claude-gateway-'))
  await writeFile(join(root, 'gateway-protocols.json'), JSON.stringify({
    modelProtocols: {
      'gpt-test': 'responses',
      'employee-model': 'messages',
      'planner-model': 'messages',
    },
    messagesMaxTokens: 2048,
  }))
  await loadGatewayProtocolConfig(root)
  const sessionDir = join(root, 'sessions')
  await mkdir(sessionDir)
  const saved = SessionManager.create(root, sessionDir)
  const timestamp = Date.now()
  const legacyIds = ['A', 'B'].map(suffix => 'call_' + 'x'.repeat(64) + suffix + '|fc_' + suffix)
  saved.appendMessage({ role: 'user', content: 'Previous question', timestamp })
  saved.appendMessage({ role: 'assistant', api: 'openai-responses', provider: 'sep-gateway', model: 'gpt-test',
    timestamp, stopReason: 'toolUse', content: [
      { type: 'thinking', thinking: 'foreign thinking',
        thinkingSignature: JSON.stringify({ type: 'reasoning', id: 'rs_fixture', encrypted_content: 'foreign signature' }) },
      ...legacyIds.map(id => ({ type: 'toolCall' as const, id, name: CURRENT_TIME_TOOL_NAME, arguments: { timezone: 'UTC' } })),
    ], usage: { input: 1, output: 1, totalTokens: 2, cacheRead: 0, cacheWrite: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } })
  for (const toolCallId of legacyIds) saved.appendMessage({ role: 'toolResult', toolName: CURRENT_TIME_TOOL_NAME, toolCallId,
    timestamp, isError: false, content: [{ type: 'text', text: 'previous result' }] })
  type Block = { type: string; id?: string; name?: string; tool_use_id?: string; source?: { data?: string } }
  const requests: Array<{ path?: string; auth?: string; apiKey?: string | string[]; version?: string | string[];
    body: { model: string; max_tokens?: number; stream: boolean; store?: boolean;
      messages?: Array<{ content: Block[] }>; tools?: Array<{ name: string; input_schema: object }> } }> = []
  const traces: ModelTraceEntry[] = []
  const sessions: PiAgentSession[] = []
  let throttleNextRequest = false
  const server = createServer(async (req, res) => {
    let raw = ''
    for await (const part of req) raw += part
    requests.push({ path: req.url, auth: req.headers.authorization, apiKey: req.headers['x-api-key'],
      version: req.headers['anthropic-version'], body: JSON.parse(raw) })
    if (throttleNextRequest) {
      throttleNextRequest = false
      res.writeHead(429, { 'content-type': 'application/json', 'retry-after-ms': '10' })
      res.end(JSON.stringify({ type: 'error', error: { type: 'rate_limit_error', message: 'please wait' } }))
      return
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    if (req.url?.endsWith('/responses')) {
      writeResponseDelta(res, { content: 'GPT 完成' }, 'stop')
      endResponse(res)
    } else if (requests.at(-1)?.body.model === 'planner-model') {
      res.end(sse([start, { type: 'content_block_start', index: 0,
        content_block: { type: 'tool_use', id: 'toolu_plan', name: 'submit_plan', input: {} } },
      { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"title":"Fixture plan"}' } },
      ...end('tool_use')]))
    } else if (requests.length === 1) {
      res.end(sse([start, { type: 'content_block_start', index: 0,
        content_block: { type: 'tool_use', id: 'toolu_fixture', name: CURRENT_TIME_TOOL_NAME, input: {} } },
      { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"timezone":"UTC"}' } },
      ...end('tool_use')]))
    } else res.end(sse(textFrames))
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(async () => {
    for (const session of sessions) await session.dispose()
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
    await flushGatewayProtocolCache()
    resetGatewayProtocolConfig()
    await rm(root, { recursive: true, force: true })
  })
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const config = { runId: 'native-messages', gatewayUrl: `http://127.0.0.1:${address.port}/api/gateway/v1/`,
    workspaceDir: root, agentDir: join(root, 'agent'), sessionDir,
    getAccessToken: async () => 'test-employment-token', authorizeTool: async () => false,
    disableSkills: true, mcpServers: [], modelTrace: async (entry: ModelTraceEntry) => { traces.push(entry) } }
  const adapter = new PiCodingAgentAdapter()
  const claude = await adapter.createSession({ ...config, modelId: 'employee-model', resumeSessionFile: saved.getSessionFile() })
  sessions.push(claude)
  const image = 'iVBORw0KGgoAAAANSUhEUgAAAAB='
  await claude.prompt('Continue using the image', { images: [{ type: 'image', mimeType: 'image/png', data: image }] })
  assert.deepEqual(claude.getSettledResponse?.(), { text: 'Claude 完成', stopReason: 'stop' })
  assert.equal(requests.length, 2)
  for (const [index, request] of requests.entries()) {
    assert.equal(request.path, '/api/gateway/v1/messages')
    assert.equal(request.auth, 'Bearer test-employment-token')
    assert.equal(request.apiKey, undefined)
    assert.equal(request.version, '2023-06-01')
    assert.equal(request.body.model, 'employee-model')
    assert.equal(request.body.max_tokens, 2048)
    assert.equal(request.body.stream, true)
    assert.equal(request.body.store, undefined)
    assert.ok(request.body.tools?.find(tool => tool.name === CURRENT_TIME_TOOL_NAME)?.input_schema)
    const blocks = request.body.messages!.flatMap(msg => msg.content)
    const calls = blocks.filter(block => block.type === 'tool_use').map(block => block.id)
    assert.equal(new Set(calls).size, index + 2)
    assert.deepEqual(blocks.filter(block => block.type === 'tool_result').map(block => block.tool_use_id), calls)
    assert.ok(blocks.some(block => block.type === 'image' && block.source?.data === image))
    if (index > 0) assert.equal(calls.at(-1), 'toolu_fixture')
    assert.doesNotMatch(JSON.stringify(request.body), /foreign thinking|foreign signature/)
  }
  assert.ok(traces.some(trace => trace.metrics?.['输入Token'] === 16 && trace.metrics?.['输出Token'] === 5))
  assert.ok(!JSON.stringify(traces).includes(image))
  // Responses uses its original gateway prefix, without a trailing slash.
  const gpt = await adapter.createSession({ ...config, gatewayUrl: config.gatewayUrl.slice(0, -1), modelId: 'gpt-test',
    resumeSessionFile: claude.sessionFile ?? undefined, disableTools: true })
  sessions.push(gpt)
  await gpt.prompt('Continue on GPT')
  assert.deepEqual(gpt.getSettledResponse?.(), { text: 'GPT 完成', stopReason: 'stop' }, traces.at(-1)?.text)
  assert.equal(requests[2]?.path, '/api/gateway/v1/responses')
  assert.equal(requests[2]?.body.store, false)
  const retries: number[] = []
  claude.subscribe(event => {
    if (event.type === 'auto_retry_start') retries.push((event.data as { delayMs: number }).delayMs)
  })
  throttleNextRequest = true
  await claude.prompt('Retry this turn')
  assert.deepEqual(retries, [10])
  assert.deepEqual(requests.slice(3).map(request => request.path), ['/api/gateway/v1/messages', '/api/gateway/v1/messages'])
  assert.deepEqual(claude.getSettledResponse?.(), { text: 'Claude 完成', stopReason: 'stop' })

  const submissions: PlanSubmission[] = []
  const planner = await adapter.createSession({ ...config, modelId: 'planner-model', disableTools: true,
    onPlanSubmission: result => submissions.push(result) })
  sessions.push(planner)
  await planner.prompt('Submit the plan')
  assert.equal(requests.length, 6)
  assert.equal(requests.at(-1)?.path, '/api/gateway/v1/messages')
  assert.deepEqual(requests.at(-1)?.body.tools?.map(tool => tool.name), ['submit_plan'])
  assert.ok(requests.at(-1)?.body.tools?.[0]?.input_schema)
  assert.deepEqual(submissions, [{ kind: 'submitted', raw: '{"title":"Fixture plan"}' }])
})

it('routes DeepSeek to Chat Completions with strict SEP payload, cross-protocol history, tools and plan submission', { timeout: 20000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'csep-chat-gateway-'))
  await loadGatewayProtocolConfig(root)
  const sessionDir = join(root, 'sessions')
  await mkdir(sessionDir)
  const saved = SessionManager.create(root, sessionDir)
  const timestamp = Date.now()
  const foreignCallId = 'call_' + 'z'.repeat(64) + '|fc_item_1'
  saved.appendMessage({ role: 'user', content: 'Previous question', timestamp })
  saved.appendMessage({
    role: 'assistant', api: 'openai-responses', provider: 'sep-gateway', model: 'gpt-6-luna',
    timestamp, stopReason: 'toolUse',
    content: [
      { type: 'thinking', thinking: 'foreign reasoning', thinkingSignature: '{"type":"reasoning","encrypted_content":"secret"}' },
      { type: 'toolCall', id: foreignCallId, name: CURRENT_TIME_TOOL_NAME, arguments: { timezone: 'UTC' } },
    ],
    usage: { input: 1, output: 1, totalTokens: 2, cacheRead: 0, cacheWrite: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
  })
  saved.appendMessage({
    role: 'toolResult', toolName: CURRENT_TIME_TOOL_NAME, toolCallId: foreignCallId,
    timestamp, isError: false, content: [{ type: 'text', text: '2026-12-23T00:00:00Z' }],
  })

  const requests: Array<{ path?: string; auth?: string; body: Record<string, unknown> }> = []
  const sessions: PiAgentSession[] = []
  const server = createServer(async (req, res) => {
    let raw = ''
    for await (const part of req) raw += part
    const body = JSON.parse(raw) as Record<string, unknown>
    requests.push({ path: req.url, auth: req.headers.authorization, body })
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    if (body.model === 'deepseek-planner') {
      res.end(chatToolSse('call_plan_1', 'submit_plan', '{"title":"Chat plan"}', 'deepseek-planner'))
    } else if (requests.length === 1) {
      res.end(chatToolSse('call_live_1', CURRENT_TIME_TOOL_NAME, '{"timezone":"UTC"}', 'deepseek-v4-flash'))
    } else {
      res.end(chatTextSse('DeepSeek Chat 完成', 'deepseek-v4-flash'))
    }
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(async () => {
    for (const session of sessions) await session.dispose()
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
    await flushGatewayProtocolCache()
    resetGatewayProtocolConfig()
    await rm(root, { recursive: true, force: true })
  })

  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const config = {
    runId: 'native-chat',
    enterpriseId: 'ent-chat',
    gatewayUrl: `http://127.0.0.1:${address.port}/api/gateway/v1`,
    workspaceDir: root,
    agentDir: join(root, 'agent'),
    sessionDir,
    getAccessToken: async () => 'test-employment-token',
    authorizeTool: async () => false,
    disableSkills: true,
    mcpServers: [],
  }
  const adapter = new PiCodingAgentAdapter()
  const ds = await adapter.createSession({ ...config, modelId: 'deepseek-v4-flash', resumeSessionFile: saved.getSessionFile() })
  sessions.push(ds)
  await ds.prompt('现在几点？')
  assert.deepEqual(ds.getSettledResponse?.(), { text: 'DeepSeek Chat 完成', stopReason: 'stop' })
  assert.equal(requests.length, 2)
  for (const request of requests) {
    assert.equal(request.path, '/api/gateway/v1/chat/completions')
    assert.equal(request.auth, 'Bearer test-employment-token')
    assert.equal(request.body.store, undefined)
    assert.equal(request.body.max_completion_tokens, undefined)
    assert.equal(request.body.prompt_cache_key, undefined)
    assert.doesNotMatch(JSON.stringify(request.body), /foreign reasoning|encrypted_content|reasoning_details/)
    const msgs = request.body.messages as Array<{ role: string; tool_calls?: Array<{ id: string }>; tool_call_id?: string }>
    assert.ok(msgs.every(m => ['system', 'user', 'assistant', 'tool'].includes(m.role)))
    const assistantCallIds = msgs.flatMap(m => m.tool_calls?.map(tc => tc.id) ?? [])
    assert.ok(assistantCallIds.every(id => !id.includes('|') && id.length <= 64))
    assert.deepEqual(msgs.filter(m => m.role === 'tool').map(m => m.tool_call_id), assistantCallIds)
  }

  // Plan submission over chat/completions uses nested function tool format.
  const submissions: PlanSubmission[] = []
  const planner = await adapter.createSession({
    ...config, modelId: 'deepseek-planner', disableTools: true,
    onPlanSubmission: result => submissions.push(result),
  })
  sessions.push(planner)
  await planner.prompt('Submit the plan')
  assert.equal(requests.at(-1)?.path, '/api/gateway/v1/chat/completions')
  const tools = requests.at(-1)?.body.tools as Array<{ type: string; function: { name: string; parameters: object } }>
  assert.equal(tools?.[0]?.type, 'function')
  assert.equal(tools?.[0]?.function?.name, 'submit_plan')
  assert.deepEqual(submissions, [{ kind: 'submitted', raw: '{"title":"Chat plan"}' }])
})

it('silently falls back on pre-first-byte protocol rejection, caches verified protocol, and evicts stale cache', { timeout: 20000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'csep-proto-fallback-'))
  await loadGatewayProtocolConfig(root)
  const sessionDir = join(root, 'sessions')
  await mkdir(sessionDir)

  const paths: string[] = []
  const sessions: PiAgentSession[] = []
  let mode: 'messages-only' | 'chat-only' = 'messages-only'

  const server = createServer(async (req, res) => {
    let raw = ''
    for await (const part of req) raw += part
    const body = JSON.parse(raw) as { model?: string }
    paths.push(`${body.model}:${req.url}`)

    if (body.model === 'gpt-6-luna' && req.url?.endsWith('/responses')) {
      res.writeHead(502, { 'content-type': 'application/json', 'x-sep-error-source': 'upstream' })
      res.end(JSON.stringify({
        error: {
          message: 'This OpenAI-compatible platform does not support /v1/responses. Use /v1/chat/completions instead.',
          source: 'upstream',
          type: 'invalid_request_error',
        },
      }))
      return
    }

    if (body.model === 'deepseek-v4.1-flash-1017') {
      if (mode === 'messages-only' && req.url?.endsWith('/chat/completions')) {
        res.writeHead(403, { 'content-type': 'application/json', 'x-sep-error-source': 'upstream' })
        res.end(JSON.stringify({
          error: { message: 'This group does not allow /v1/chat/completions dispatch', type: 'permission_error' },
        }))
        return
      }
      if (mode === 'chat-only' && req.url?.endsWith('/messages')) {
        res.writeHead(400, { 'content-type': 'application/json', 'x-sep-error-source': 'upstream' })
        res.end(JSON.stringify({
          error: { message: 'This OpenAI-compatible platform does not support the Messages API. Use /v1/chat/completions instead.', type: 'invalid_request_error' },
        }))
        return
      }
    }

    res.writeHead(200, { 'content-type': 'text/event-stream' })
    if (req.url?.endsWith('/messages')) {
      res.end(sse(textFrames))
    } else {
      res.end(chatTextSse('Chat 兜底完成', body.model))
    }
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(async () => {
    for (const session of sessions) await session.dispose()
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
    await flushGatewayProtocolCache()
    resetGatewayProtocolConfig()
    await rm(root, { recursive: true, force: true })
  })

  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const baseConfig = {
    enterpriseId: 'ent-fallback',
    gatewayUrl: `http://127.0.0.1:${address.port}/api/gateway/v1`,
    workspaceDir: root,
    agentDir: join(root, 'agent'),
    sessionDir,
    getAccessToken: async () => 'test-employment-token',
    authorizeTool: async () => false,
    disableTools: true,
    disableSkills: true,
    mcpServers: [],
  }
  const adapter = new PiCodingAgentAdapter()

  // 1. deepseek-v4.1-flash-1017 tries chat/completions -> 403 unsupported -> silently switches to messages.
  const retries: number[] = []
  const s1 = await adapter.createSession({ ...baseConfig, runId: 'fb-1', modelId: 'deepseek-v4.1-flash-1017' })
  sessions.push(s1)
  s1.subscribe(e => { if (e.type === 'auto_retry_start') retries.push(1) })
  await s1.prompt('Hello')
  assert.deepEqual(s1.getSettledResponse?.(), { text: 'Claude 完成', stopReason: 'stop' })
  assert.equal(retries.length, 0)
  assert.deepEqual(paths.slice(0, 2), [
    'deepseek-v4.1-flash-1017:/api/gateway/v1/chat/completions',
    'deepseek-v4.1-flash-1017:/api/gateway/v1/messages',
  ])

  // 2. A brand-new session hits the TTL cache and goes straight to /messages (0 wasted requests).
  const s2 = await adapter.createSession({ ...baseConfig, runId: 'fb-2', modelId: 'deepseek-v4.1-flash-1017' })
  sessions.push(s2)
  await s2.prompt('Second session')
  assert.deepEqual(s2.getSettledResponse?.(), { text: 'Claude 完成', stopReason: 'stop' })
  assert.equal(paths.length, 3)
  assert.equal(paths[2], 'deepseek-v4.1-flash-1017:/api/gateway/v1/messages')

  // 3. Relay changes to chat-only: cached /messages fails with 400 unsupported -> invalidates cache and switches to /chat/completions!
  mode = 'chat-only'
  const s3 = await adapter.createSession({ ...baseConfig, runId: 'fb-3', modelId: 'deepseek-v4.1-flash-1017' })
  sessions.push(s3)
  await s3.prompt('After relay changed')
  assert.deepEqual(s3.getSettledResponse?.(), { text: 'Chat 兜底完成', stopReason: 'stop' })
  assert.deepEqual(paths.slice(3, 5), [
    'deepseek-v4.1-flash-1017:/api/gateway/v1/messages',
    'deepseek-v4.1-flash-1017:/api/gateway/v1/chat/completions',
  ])

  // 4. GPT model falls back from /responses (502 unsupported) -> /chat/completions seamlessly.
  const s4 = await adapter.createSession({ ...baseConfig, runId: 'fb-4', modelId: 'gpt-6-luna' })
  sessions.push(s4)
  await s4.prompt('GPT fallback')
  assert.deepEqual(s4.getSettledResponse?.(), { text: 'Chat 兜底完成', stopReason: 'stop' })
  assert.deepEqual(paths.slice(5, 7), [
    'gpt-6-luna:/api/gateway/v1/responses',
    'gpt-6-luna:/api/gateway/v1/chat/completions',
  ])
})

it('gates protocol fallback conservatively and normalizes strict Chat Completions payloads', () => {
  // Positive cases: explicit protocol unsupported errors.
  assert.equal(isProtocolUnsupportedFailure({
    kind: 'http',
    diagnostic: { httpStatus: 403, source: 'upstream', message: 'This group does not allow /v1/messages dispatch' },
    metadata: { reasonCode: 'REQUEST_DENIED' },
  }, 'messages'), true)
  assert.equal(isProtocolUnsupportedFailure({
    kind: 'http',
    diagnostic: { httpStatus: 400, source: 'upstream', message: 'This OpenAI-compatible platform does not support the Messages API. Use /v1/chat/completions instead.' },
    metadata: { reasonCode: 'MODEL_INVALID_REQUEST' },
  }, 'messages'), true)
  assert.equal(isProtocolUnsupportedFailure({
    kind: 'http',
    diagnostic: { httpStatus: 404, source: 'platform', message: 'Cannot POST /api/gateway/v1/messages' },
    metadata: {},
  }, 'messages'), true)
  assert.equal(isProtocolUnsupportedFailure({
    kind: 'http',
    diagnostic: { httpStatus: 400, source: 'platform', code: 'GATEWAY_PROTOCOL_UNSUPPORTED', message: 'unsupported' },
    metadata: {},
  }, 'messages'), true)

  // Negative cases: auth, billing, rate limit, pricing, platform permission, context overflow, SSE errors NEVER fallback.
  assert.equal(isProtocolUnsupportedFailure({
    kind: 'http',
    diagnostic: { httpStatus: 403, source: 'platform', code: 'MODEL_NOT_ALLOWED', message: '该模型不在当前成员允许范围内' },
    metadata: { reasonCode: 'REQUEST_DENIED' },
  }, 'messages'), false)
  assert.equal(isProtocolUnsupportedFailure({
    kind: 'http',
    diagnostic: { httpStatus: 403, source: 'platform', code: 'INSUFFICIENT_BALANCE', message: '企业算力余额不足' },
    metadata: { reasonCode: 'MODEL_INSUFFICIENT_FUNDS' },
  }, 'messages'), false)
  assert.equal(isProtocolUnsupportedFailure({
    kind: 'http',
    diagnostic: { httpStatus: 503, source: 'upstream', code: 'model_base_price_not_configured', message: '模型尚未设置基础价格' },
    metadata: {},
  }, 'messages'), false)
  assert.equal(isProtocolUnsupportedFailure({
    kind: 'http',
    diagnostic: { httpStatus: 429, source: 'upstream', message: 'rate limit exceeded' },
    metadata: { reasonCode: 'RATE_LIMITED' },
  }, 'messages'), false)
  assert.equal(isProtocolUnsupportedFailure({
    kind: 'sse',
    diagnostic: { httpStatus: 200, source: 'upstream', message: 'does not support the Messages API' },
    metadata: {},
  }, 'messages'), false)

  // Directional binding: never match errors rejecting another protocol or recommending the current protocol.
  assert.equal(isProtocolUnsupportedFailure({
    kind: 'http',
    diagnostic: { httpStatus: 400, source: 'upstream', message: 'This OpenAI-compatible platform does not support the Messages API. Use /v1/chat/completions instead.' },
    metadata: { reasonCode: 'MODEL_INVALID_REQUEST' },
  }, 'chat/completions'), false)
  assert.equal(isProtocolUnsupportedFailure({
    kind: 'http',
    diagnostic: { httpStatus: 400, source: 'upstream', message: 'Use /v1/chat/completions instead' },
    metadata: {},
  }, 'chat/completions'), false)
  assert.equal(isProtocolUnsupportedFailure({
    kind: 'http',
    diagnostic: { httpStatus: 400, source: 'upstream', message: 'Use /v1/chat/completions instead' },
    metadata: {},
  }, 'responses'), true)
  assert.equal(isProtocolUnsupportedFailure({
    kind: 'http',
    diagnostic: { httpStatus: 400, source: 'upstream', message: 'endpoint /v1/responses is not supported' },
    metadata: {},
  }, 'messages'), false)
  assert.equal(isProtocolUnsupportedFailure({
    kind: 'http',
    diagnostic: { httpStatus: 400, source: 'upstream', message: 'endpoint /v1/responses is not supported' },
    metadata: {},
  }, 'responses'), true)
  assert.equal(isProtocolUnsupportedFailure({
    kind: 'http',
    diagnostic: { httpStatus: 403, source: 'upstream', message: 'This group does not allow /v1/messages dispatch' },
    metadata: {},
  }, 'chat/completions'), false)
  assert.equal(isProtocolUnsupportedFailure({
    kind: 'http',
    diagnostic: { httpStatus: 403, source: 'upstream', message: 'This group does not allow /v1/chat/completions dispatch' },
    metadata: {},
  }, 'chat/completions'), true)

  // Serialized error wrappers are traversed structurally so echoed user text cannot spoof fallback.
  assert.equal(isProtocolUnsupportedFailure({
    kind: 'http',
    diagnostic: {
      httpStatus: 400,
      source: 'upstream',
      message: JSON.stringify({ request: { prompt: 'does not support the Messages API' }, error: { message: 'invalid parameter' } }),
    },
    metadata: {},
  }, 'messages'), false)
  assert.equal(isProtocolUnsupportedFailure({
    kind: 'http',
    diagnostic: {
      httpStatus: 400,
      source: 'upstream',
      message: '{"request":{"prompt":"does not support the Messages API',
    },
    metadata: {},
  }, 'messages'), false)
  assert.equal(isProtocolUnsupportedFailure({
    kind: 'http',
    diagnostic: {
      httpStatus: 400,
      source: 'upstream',
      message: JSON.stringify({ error: { message: 'This platform does not support /v1/messages' } }),
    },
    metadata: {},
  }, 'messages'), true)

  // Bounded model-does-not-exist check disqualifies fallback without catastrophic backtracking.
  assert.equal(isProtocolUnsupportedFailure({
    kind: 'http',
    diagnostic: { httpStatus: 400, source: 'upstream', message: "The model 'missing-x' does not exist; does not support /v1/messages" },
    metadata: {},
  }, 'messages'), false)
  assert.equal(isProtocolUnsupportedFailure({
    kind: 'http',
    diagnostic: { httpStatus: 400, source: 'upstream', message: `model ${'a'.repeat(5000)} rejected` },
    metadata: {},
  }, 'messages'), false)

  // Strict payload normalization coerces developer -> system, strips unknown keys, and drops orphan tool results.
  const normalized = normalizeChatCompletionsPayload({
    model: 'deepseek-v4-flash',
    stream: true,
    store: false,
    max_completion_tokens: 4096,
    prompt_cache_key: 'abc',
    messages: [
      { role: 'developer', content: [{ type: 'text', text: 'sys prompt' }] },
      { role: 'user', content: 'hi' },
      { role: 'tool', tool_call_id: 'orphan_id', content: 'should be dropped' },
      { role: 'assistant', content: null, reasoning_details: [{ bad: true }], tool_calls: [{ id: 'tc_1', type: 'function', function: { name: 'foo', arguments: '{}' } }] },
      { role: 'tool', tool_call_id: 'tc_1', content: [{ type: 'text', text: 'ok' }] },
    ],
  })
  assert.equal(normalized.store, undefined)
  assert.equal(normalized.max_completion_tokens, undefined)
  assert.equal(normalized.prompt_cache_key, undefined)
  const msgs = normalized.messages as Array<Record<string, unknown>>
  assert.equal(msgs.length, 4)
  assert.equal(msgs[0]?.role, 'system')
  assert.equal(msgs[0]?.content, 'sys prompt')
  assert.equal(msgs[2]?.reasoning_details, undefined)
  assert.equal(msgs[3]?.role, 'tool')
  assert.equal(msgs[3]?.content, 'ok')
})

it('retains partial Claude and Chat Completions text but rejects missing termination and maps native errors', async () => {
  for (const scenario of [
    { protocol: 'messages' as const, body: sse(textFrames.slice(0, -1)), match: /event: message_start/, text: /Claude 完成/, kind: 'incomplete', code: undefined },
    { protocol: 'messages' as const, body: sse([...textFrames.slice(0, 3), { type: 'error', error: { type: 'rate_limit_error', message: 'slow down' } }]),
      match: /event: message_start/, text: /Claude 完成/, kind: 'sse', code: 'RATE_LIMITED' },
    { protocol: 'chat/completions' as const,
      body: sse([
        { id: 'c1', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { role: 'assistant', content: '局部文本' }, finish_reason: null }] },
      ]) + 'data: [DONE]\n\n',
      match: /局部文本/, text: /局部文本/, kind: 'incomplete', code: undefined },
  ]) {
    const failures: GatewayResponseFailure[] = []
    const response = await guardGatewayResponse(new Response(scenario.body, { headers: { 'content-type': 'text/event-stream' } }),
      { protocol: scenario.protocol, sdkOverflow: () => false, onFailure: failure => failures.push(failure) })
    const reader = response.body!.getReader()
    const decoder = new TextDecoder()
    const first = decoder.decode((await reader.read()).value)
    assert.match(first, scenario.match)
    if (scenario.protocol === 'messages') {
      await reader.read()
      assert.match(decoder.decode((await reader.read()).value), scenario.text)
    }
    await assert.rejects(async () => {
      while (!(await reader.read()).done) { /* Read the remainder. */ }
    })
    assert.equal(failures[0]?.kind, scenario.kind)
    assert.equal(failures[0]?.metadata.reasonCode, scenario.code)
  }
})
