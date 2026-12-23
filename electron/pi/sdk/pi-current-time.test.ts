import { endResponse, fixtureTranscript, writeResponseDelta } from '../../../scripts/responses-test-fixture'
import { describe, it } from 'node:test'
import * as assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { SessionManager } from '@earendil-works/pi-coding-agent'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CURRENT_TIME_TOOL_NAME, currentTimeToolDefinition } from './pi-current-time'
import { PiCodingAgentAdapter } from './pi-coding-agent-adapter'
import type { PiAgentEvent, PiAgentSession } from './pi-agent-runtime'

async function query(input: unknown, at = '2026-11-13T16:04:05.678Z') {
  const tool = currentTimeToolDefinition(() => Date.parse(at))
  return tool.execute('time', input, undefined, undefined, {} as never)
}

describe('current-time tool', () => {
  it('returns one consistent instant across the local date boundary', async () => {
    const result = await query({ timezone: 'Asia/Shanghai' })
    assert.deepEqual(JSON.parse((result.content[0] as { text: string }).text), {
      localTime: '2026-11-14T00:04:05+08:00', utcTime: '2026-11-13T16:04:05.678Z',
      timezone: 'Asia/Shanghai', weekday: 'Saturday', timestampMs: Date.parse('2026-11-13T16:04:05.678Z'), source: 'system-clock',
    })
  })

  it('defaults to the host timezone and supports UTC and fractional offsets', async () => {
    const host = await query({})
    assert.equal((host.details as { timezone: string }).timezone, new Intl.DateTimeFormat().resolvedOptions().timeZone)
    for (const [timezone, expected] of [['UTC', '2026-11-13T16:04:05+00:00'], ['Asia/Kathmandu', '2026-11-13T21:49:05+05:45']]) {
      const result = await query({ timezone })
      assert.equal((result.details as { localTime: string }).localTime, expected)
    }
  })

  it('uses the requested timezone DST offset at the measured instant', async () => {
    for (const [at, expected] of [['2026-07-01T00:00:00Z', '2026-06-30T20:00:00-04:00'], ['2026-12-01T00:00:00Z', '2026-11-30T19:00:00-05:00']]) {
      const result = await query({ timezone: 'America/New_York' }, at)
      assert.equal((result.details as { localTime: string }).localTime, expected)
    }
  })

  it('rejects invalid input and never silently replaces an invalid timezone', async () => {
    for (const input of [null, { timezone: 8 }, { timezone: '' }, { timezone: ' '.repeat(3) }, { unexpected: true }]) {
      await assert.rejects(query(input), /Invalid time query/)
    }
    await assert.rejects(query({ timezone: 'Mars/Olympus' }), /Invalid timezone/)
    const controller = new AbortController()
    controller.abort()
    await assert.rejects(currentTimeToolDefinition().execute('time', {}, controller.signal, undefined, {} as never), /abort/i)
  })
})

const chunk = writeResponseDelta

it('executes only the recoverable call and replays only its matching result', async t => {
  const root = await mkdtemp(join(tmpdir(), 'sep-partial-calls-'))
  const requests: Array<{ input: Array<{ type?: string; call_id?: string }>; store: boolean }> = []
  const server = createServer(async (request, response) => {
    let raw = ''
    for await (const part of request) raw += part
    requests.push(JSON.parse(raw))
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    if (requests.length > 1) {
      writeResponseDelta(response, { content: 'finished' }, 'stop')
      endResponse(response)
      return
    }
    const bad = { type: 'function_call', id: 'fc_discard', name: CURRENT_TIME_TOOL_NAME, arguments: '{}' }
    const good = { ...bad, id: 'fc_keep', call_id: 'original-call' }
    for (const event of [
      { type: 'response.output_item.added', output_index: 0, item: bad },
      { type: 'response.output_item.added', output_index: 1, item: good },
      { type: 'response.output_item.done', output_index: 1, item: { ...good, call_id: undefined } },
      { type: 'response.output_item.done', output_index: 0, item: bad },
      { type: 'response.completed', response: { status: 'completed', output: [bad, good] } },
    ]) response.write('data: ' + JSON.stringify(event) + '\n\n')
    response.end()
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(async () => {
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
    await rm(root, { recursive: true, force: true })
  })
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const traces: string[] = []
  const executed: unknown[] = []
  const session = await new PiCodingAgentAdapter().createSession({ modelId: 'test', runId: 'mixed', workspaceDir: root,
    sessionDir: join(root, 'sessions'), agentDir: join(root, 'agent'), gatewayUrl: `http://127.0.0.1:${address.port}/v1`,
    getAccessToken: async () => 'test-token', authorizeTool: async () => false, disableSkills: true, mcpServers: [],
    modelTrace: async entry => { if (entry.text.startsWith('Responses 回执')) traces.push(entry.text) } })
  try {
    session.subscribe(event => {
      if (event.type === 'tool_execution_start') executed.push((event.data as { toolId: string }).toolId)
    })
    await session.prompt('Time')
    assert.deepEqual(session.getSettledResponse?.(), { text: 'finished', stopReason: 'stop' })
  } finally { await session.dispose() }
  assert.deepEqual(executed, ['original-call|fc_keep'])
  assert.equal(requests.length, 2)
  assert.equal(requests[1].store, false)
  const pairs = requests[1].input.filter(i => i.type?.startsWith('function_call'))
  assert.deepEqual(pairs.map(i => [i.type, i.call_id]), [['function_call', 'original-call'], ['function_call_output', 'original-call']])
  assert.doesNotMatch(JSON.stringify(requests[1].input), /fc_discard/)
  assert.match(traces.join(''), /call_id_recovered/)
  assert.match(traces.join(''), /call_id_missing_skipped/)
  assert.doesNotMatch(traces.join(''), /fc_discard|original-call|fc_keep/)
})

for (const [api, previousModel] of [['openai-completions', 'test'], ['openai-completions', 'older-model'],
  ['openai-responses', 'older-model']] as const) it(`resumes ${api} from ${previousModel} and preserves distinct call IDs over two Responses tool rounds`, async t => {
  const root = await mkdtemp(join(tmpdir(), 'sep-responses-history-'))
  const sessionDir = join(root, '.pi-sessions')
  await mkdir(sessionDir)
  const saved = SessionManager.create(root, sessionDir)
  const oldIds = ['A', 'B'].map(suffix => 'call_' + 'k'.repeat(60) + suffix)
  const args = { timezone: 'UTC' }
  const timestamp = Date.now()
  saved.appendMessage({ role: 'user', content: 'Previous question', timestamp })
  const savedIds = oldIds.map(id => api === 'openai-responses' ? id + '|fc_' + id : id)
  saved.appendMessage({ role: 'assistant', api, provider: 'sep-gateway', model: previousModel, timestamp,
    stopReason: 'toolUse', content: [
      { type: 'thinking', thinking: 'private Chat reasoning', thinkingSignature: 'legacy-signature' },
      ...savedIds.map(id => ({ type: 'toolCall' as const, name: CURRENT_TIME_TOOL_NAME, id, arguments: args })),
    ],
    usage: { input: 1, output: 1, totalTokens: 2, cacheRead: 0, cacheWrite: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } })
  for (const [index, id] of savedIds.entries()) saved.appendMessage({ role: 'toolResult', toolName: CURRENT_TIME_TOOL_NAME, toolCallId: id,
    isError: false, timestamp, content: [{ type: 'text', text: 'saved result ' + oldIds[index] }] })
  const requests: Array<{ url?: string; auth?: string; affinity?: string | string[]; body: { model: string; input: Array<{
    type?: string; call_id?: string; output?: string; id?: string }>; store: boolean } }> = []
  const server = createServer(async (request, response) => {
    let raw = ''
    for await (const part of request) raw += part
    requests.push({ url: request.url, auth: request.headers.authorization, affinity: request.headers.session_id, body: JSON.parse(raw) })
    const n = requests.length
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    if (n <= 2) {
      const item = { type: 'function_call', id: 'fc_new-' + n, call_id: 'new-' + n,
        name: CURRENT_TIME_TOOL_NAME, arguments: JSON.stringify(args) }
      const pending = { ...item, call_id: undefined }
      response.write(`event: response.output_item.added\ndata: ${JSON.stringify({ output_index: 0, item: pending })}\n\n`)
      response.write(`event: response.output_item.done\ndata: ${JSON.stringify({ output_index: 0, item: n === 1 ? item : pending })}\n\n`)
      const result = { object: 'response', status: 'completed', output: [item] }
      response.end(`event: response.done\ndata: ${JSON.stringify({ response: result })}\n\n`)
      return
    }
    writeResponseDelta(response, { content: 'finished' }, 'stop')
    endResponse(response)
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(async () => {
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
    await rm(root, { recursive: true, force: true })
  })
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const session = await new PiCodingAgentAdapter().createSession({ modelId: 'test', runId: 'resume', workspaceDir: root,
    sessionDir, agentDir: join(root, 'agent'), gatewayUrl: `http://127.0.0.1:${address.port}/api/gateway/v1`,
    resumeSessionFile: saved.getSessionFile(), getAccessToken: async () => 'test-token', authorizeTool: async () => false,
    disableSkills: true, mcpServers: [] })
  try {
    await session.prompt('Continue')
    assert.equal(requests.length, 3)
    assert.deepEqual(session.getSettledResponse?.(), { text: 'finished', stopReason: 'stop' })
  } finally {
    await session.dispose()
  }
  for (const [index, request] of requests.entries()) {
    const ids = [...oldIds, ...['new-1', 'new-2'].slice(0, index)]
    assert.equal(request.url, '/api/gateway/v1/responses')
    assert.equal(request.auth, 'Bearer test-token')
    assert.equal(request.affinity, undefined)
    assert.equal(request.body.store, false)
    assert.equal(request.body.model, 'test')
    assert.ok(Object.keys(request.body).every(key => ['model', 'input', 'temperature', 'stream', 'tools', 'store'].includes(key)))
    const calls = request.body.input.filter(item => item.type === 'function_call')
    const outputs = request.body.input.filter(item => item.type === 'function_call_output')
    assert.deepEqual(calls.map(call => call.call_id), ids)
    assert.deepEqual(outputs.map(item => item.call_id), ids)
    assert.ok(calls.slice(0, 2).every(call => !call.id))
    assert.doesNotMatch(JSON.stringify(request.body.input), /private Chat reasoning|legacy-signature/)
    assert.deepEqual(outputs.slice(0, 2).map(item => item.output), oldIds.map(id => 'saved result ' + id))
    assert.deepEqual(calls.slice(2).map(call => call.id), ids.slice(2).map(id => 'fc_' + id))
  }
})

describe('current-time tool in a real Pi session', () => {
  for (const scenario of ['read-only', 'workspace-edit', 'full-local', 'planner', 'disabled', 'invalid-timezone'] as const) {
    it(`${scenario}: registration, execution and model result`, { timeout: 15_000 }, async () => {
      const root = await mkdtemp(join(tmpdir(), 'sep-time-'))
      const requests: Array<{ tools?: Array<{ function: { name: string } }>; messages: Array<Record<string, unknown>> }> = []
      const events: PiAgentEvent[] = []
      let approvals = 0
      const disabled = scenario === 'planner' || scenario === 'disabled'
      const server = createServer(async (request, response) => {
        let body = ''
        for await (const part of request) body += String(part)
        requests.push(fixtureTranscript(JSON.parse(body)) as typeof requests[number])
        response.writeHead(200, { 'content-type': 'text/event-stream' })
        if (requests.length === 1 && !disabled) {
          chunk(response, { role: 'assistant', tool_calls: [{ index: 0, id: 'call-time', type: 'function', function: {
            name: CURRENT_TIME_TOOL_NAME, arguments: JSON.stringify({ timezone: scenario === 'invalid-timezone' ? 'Mars/Olympus' : 'Asia/Shanghai' }),
          } }] }, 'tool_calls')
        } else chunk(response, { role: 'assistant', content: 'Time query completed.' }, 'stop')
        endResponse(response)
      })
      await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
      const address = server.address()
      assert.ok(address && typeof address !== 'string')
      let session: PiAgentSession | undefined
      try {
        session = await new PiCodingAgentAdapter().createSession({
          runId: `time-${scenario}`, modelId: 'test', gatewayUrl: `http://127.0.0.1:${address.port}/v1`,
          workspaceDir: root, agentDir: join(root, 'agent'), sessionDir: join(root, 'sessions'),
          getAccessToken: async () => 'fake-token', authorizeTool: async () => { approvals++; return false },
          disableTools: scenario === 'disabled', disableSkills: true, mcpServers: [],
          toolPolicy: { preset: scenario === 'workspace-edit' || scenario === 'full-local' ? scenario : 'read-only',
            allowedTools: scenario === 'planner' ? [] : ['read'], allowedPaths: [], deniedPaths: [],
            commandPolicy: 'disabled', approvalMode: 'confirm-each', workspaceDir: root },
        })
        session.subscribe(event => events.push(event))
        const before = Date.now()
        await session.prompt('What time is it in Shanghai?')
        const names = requests[0]!.tools?.map(tool => tool.function.name) ?? []
        assert.equal(names.includes(CURRENT_TIME_TOOL_NAME), !disabled)
        assert.equal(approvals, 0)
        if (disabled) assert.equal(events.some(event => event.type === 'tool_execution_start'), false)
        else {
          assert.equal(requests.length, 2)
          const result = requests[1]!.messages.find(message => message.role === 'tool')
          assert.equal(result?.tool_call_id, 'call-time')
          if (scenario === 'invalid-timezone') assert.match(String(result?.content), /Invalid timezone/)
          else {
            const value = JSON.parse(String(result?.content))
            assert.equal(value.timezone, 'Asia/Shanghai')
            assert.ok(value.timestampMs >= before && value.timestampMs <= Date.now())
          }
          const end = events.find(event => event.type === 'tool_execution_end')
          assert.ok(end)
          assert.equal((end.data as { success: boolean }).success, scenario !== 'invalid-timezone')
        }
      } finally {
        await session?.dispose()
        server.closeAllConnections()
        await new Promise<void>(resolve => server.close(() => resolve()))
      }
    })
  }
})
