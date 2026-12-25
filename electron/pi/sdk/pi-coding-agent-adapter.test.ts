import { endResponse, fixtureTranscript, writeResponseDelta } from '../../../scripts/responses-test-fixture'
import { describe, it } from 'node:test'
import * as assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { createRequire, Module } from 'node:module'
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { PiCodingAgentAdapter, normalizeEvent, normalizeGatewayPayload, sessionToolOptions, classifyToolFailure, buildGatewayRequestLogFields, buildGatewayThinkingLogFields } from './pi-coding-agent-adapter'
import type { AgentSessionEvent } from '@earendil-works/pi-coding-agent'
import type { PiAgentEvent, PiAgentSessionConfig } from './pi-agent-runtime'
import type { MediaHostTools, MediaToolName } from '../../domain/media-tools'
import { AppError } from '../../errors/app-error'
import { setLogSink } from '../../common/logger'
import { prepareCommonSkills } from './common-skills'
import { OFFICE_TOOL_NAME } from './pi-office-policy'
import { translatePiNativeSystemPrompt } from './pi-native-system-prompt'
import { BROWSER_MODE_TOOL, BrowserModeSession } from './pi-browser-runtime'
import { SharedBrowserOwner } from './pi-browser-owner'
import { browserWorkspaceFixture } from './browser-workspace-fixture'
import { BROWSER_VISUAL_SNAPSHOT } from './pi-browser-workspace'
import { BROWSER_READ_PUBLIC_PAGES } from './pi-public-browser-tool'
import { BROWSER_EXTRACT, BROWSER_SAVE_ASSETS, BROWSER_SCROLL } from './pi-browser-page-tools'
import { createPlaywrightMcpServer, isRoutineBrowserCall, PLAYWRIGHT_GUIDELINES, PLAYWRIGHT_HANDOFF_GUIDELINES, PLAYWRIGHT_TOOL_SNIPPETS } from './pi-playwright-mcp'
import { evaluateDingTalkCommand } from '../../runtime/dingtalk-command'
import { ToolApprovals } from '../../runtime/run-approvals'
import { MailAssistantWorkspaceRuntime } from '../../runtime/mail-assistant-workspace'
import { MailError } from '../../runtime/mail-assistant-api'
import type { MailAttachment } from '../../../src/shared/mail-assistant'
import type { ModelTraceEntry } from '../../domain/model-trace'
import { RUN_POWERSHELL_TOOL, RUN_PYTHON_TOOL } from '../../../src/shared/python-tool'
import { CAD_BUILD_TOOL_NAME } from '../../../src/shared/tool-approval'
import { PDF_EXPORT_TOOL } from './pi-managed-file-tools'
import { queryXlsx } from '../../runtime/xlsx-analyzer'
import { summarizeResponsesInput } from './responses-call-id'
import { ToolBatch } from './pi-tool-batch'

const readOnlyPolicy = {
  allowedTools: ['read', 'grep', 'find', 'ls'],
  allowedPaths: [],
  deniedPaths: [],
  commandPolicy: 'disabled' as const,
  approvalMode: 'auto-approve' as const,
  workspaceDir: 'C:/workspace',
}

describe('thinking event projection', () => {
  it('forwards only actual thinking deltas and redacts their contents', () => {
    const event = { type: 'message_update', assistantMessageEvent: { type: 'thinking_delta', delta: 'Inspect files. Bearer secret-access-token password="private-password"' } } as unknown as AgentSessionEvent
    const projected = normalizeEvent(event)
    assert.equal(projected?.type, 'thinking_delta')
    assert.match(JSON.stringify(projected), /Inspect files/)
    assert.doesNotMatch(JSON.stringify(projected), /secret-access-token|private-password/)
    assert.equal(normalizeEvent({ ...event, assistantMessageEvent: { type: 'thinking_start' } } as unknown as AgentSessionEvent), null)
  })
})

it('only explicit, completed Responses commentary becomes model progress', () => {
  const update = (phase: unknown, api = 'openai-responses') => ({ type: 'message_update', assistantMessageEvent: {
    type: 'text_end', contentIndex: 0, content: '正在核对。 Bearer fixture-private-value',
    partial: { api, content: [{ type: 'text', textSignature: JSON.stringify({ v: 1, id: 'msg_test', phase }) }] },
  } }) as unknown as AgentSessionEvent
  assert.deepEqual(normalizeEvent(update('commentary'), 'message-x'), {
    type: 'model_commentary', data: { text: '正在核对。 Bearer [redacted]', blockId: 'message-x:0' },
  })
  assert.equal(normalizeEvent(update('commentary')), null)
  assert.equal(normalizeEvent(update('final_answer'), 'message-x'), null)
  assert.equal(normalizeEvent(update(undefined), 'message-x'), null)
  assert.equal(normalizeEvent(update('commentary', 'openai-completions'), 'message-x'), null)
})

it('keeps reply deltas streaming and removes completed commentary in a real Pi session without tools', async () => {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'sep-commentary-'))
  const { RunResponseBuffer } = await import('../../../src/shared/run-response')
  const buffer = new RunResponseBuffer()
  const frame = (type: string, fields: object) => `data: ${JSON.stringify({ type, ...fields })}\n\n`
  const message = (id: string, phase: string | undefined, text: string, status: string) => ({
    id, role: 'assistant', type: 'message', ...(phase ? { phase } : {}), status,
    content: text ? [{ type: 'output_text', text, annotations: [] }] : [],
  })
  const progress = message('msg_progress', 'commentary', 'Checking.', 'completed')
  const final = message('msg_final', undefined, 'Done now.', 'completed')
  const server = createServer((request, response) => {
    request.resume()
    request.on('end', () => {
      response.writeHead(200, { 'Content-Type': 'text/event-stream' })
      for (const [output_index, item, parts] of [[0, progress, ['Checking.']], [1, final, ['Done ', 'now.']]] as const) {
        response.write(frame('response.output_item.added', { output_index, item: message(item.id, item.phase, '', 'in_progress') }))
        for (const delta of parts) response.write(frame('response.output_text.delta', { output_index, item_id: item.id, delta }))
        response.write(frame('response.output_item.done', { output_index, item }))
      }
      response.end(frame('response.completed', { response: { status: 'completed', output: [progress, final] } }))
    })
  })
  let session: Awaited<ReturnType<PiCodingAgentAdapter['createSession']>> | undefined
  const restoreLog = setLogSink(() => {})
  try {
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    assert.ok(address && typeof address !== 'string')
    session = await new PiCodingAgentAdapter().createSession({
      runId: 'run', modelId: 'model', gatewayUrl: `http://127.0.0.1:${address.port}/v1`,
      workspaceDir: root, agentDir: join(root, 'agent'), sessionDir: join(root, 'sessions'), mcpServers: [],
      getAccessToken: async () => 'synthetic-token', authorizeTool: async () => false, disableTools: true, conversationProgress: true,
    })
    const answers: (string | undefined)[] = []
    const commentary: string[] = []
    session.subscribe(event => {
      buffer.applyTextEvent('run', event)
      if (event.type === 'text_delta' || event.type === 'model_commentary') answers.push(buffer.get('run'))
      if (event.type === 'model_commentary') commentary.push((event.data as { text: string }).text)
    })
    await session.prompt('Test desktop conversation output.')
    assert.deepEqual(commentary, ['Checking.'])
    assert.deepEqual(answers, ['Checking.', undefined, 'Done ', 'Done now.'])
    assert.equal(session.getSettledResponse?.().text, 'Done now.')
    session.setDiagnostics?.({ runId: 'run', conversationProgress: false })
    buffer.clear()
    commentary.length = 0
    await session.prompt('Test unchanged output when the timeline is disabled.')
    assert.deepEqual(commentary, [])
    assert.equal(buffer.get('run'), 'Checking.Done now.')
    assert.equal(session.getSettledResponse?.().text, 'Checking.Done now.')
  } finally {
    await session?.dispose()
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
    await rm(root, { recursive: true, force: true })
    restoreLog()
  }
})

describe('task tool policy session options', () => {
  it('advertises PDF export only with a managed write grant', () => {
    const policy = { ...readOnlyPolicy, fileAccess: 'workspace' as const, allowedTools: ['write'] }
    assert.ok(sessionToolOptions(policy).tools?.includes(PDF_EXPORT_TOOL))
    assert.equal(sessionToolOptions({ ...policy, preset: 'read-only' }).tools?.includes(PDF_EXPORT_TOOL), false)
    assert.equal(sessionToolOptions({ ...policy, allowedTools: ['read', PDF_EXPORT_TOOL] }).tools?.includes(PDF_EXPORT_TOOL), false)
    assert.equal(sessionToolOptions(policy, true).noTools, 'all')
  })

  it('advertises staged Python independently of file access', () => {
    const local = { ...readOnlyPolicy, fileAccess: 'local' as const, allowedTools: ['read', 'write', RUN_PYTHON_TOOL] }
    const tools = (policy: PiAgentSessionConfig['toolPolicy'], available = true, disabled = false) =>
      sessionToolOptions(policy, disabled, [], [], [], false, false, false, available).tools ?? []
    assert.ok(tools(local).includes(RUN_PYTHON_TOOL))
    for (const policy of [undefined, { ...local, preset: 'read-only' as const }, { ...local, fileAccess: 'workspace' as const },
      { ...local, unattended: true }, { ...local, allowedPaths: ['reports'] }, { ...local, deniedPaths: ['secrets'] }]) {
      assert.ok(tools(policy).includes(RUN_PYTHON_TOOL))
    }
    assert.ok(!tools(local, false).includes(RUN_PYTHON_TOOL))
    assert.ok(!tools(local, true, true).includes(RUN_PYTHON_TOOL))
  })

  it('advertises policy tools without the removed web search', () => {
    assert.deepEqual(sessionToolOptions(readOnlyPolicy), {
      tools: ['read', 'grep', 'find', 'ls', 'get_current_time'],
    })
  })

  it('keeps an empty policy free of the removed web search', () => {
    assert.deepEqual(sessionToolOptions({ ...readOnlyPolicy, allowedTools: [] }), {
      tools: [],
    })
  })

  it('advertises only default tools when no task policy is present', () => {
    assert.deepEqual(sessionToolOptions(undefined), {
      tools: ['read', 'bash', 'edit', 'write', 'get_current_time'],
    })
  })

  it('can disable all tools for planner sessions', () => {
    assert.deepEqual(sessionToolOptions(undefined, true), {
      noTools: 'all',
    })
  })
})

describe('provider request diagnostics', () => {
  it('summarizes request metadata without reading historical message bodies or tool schemas', () => {
    const historical = { get content(): never { throw new Error('Historical content must not be read') } }
    const fields = buildGatewayRequestLogFields({
      model: 'model-a', max_tokens: 16_384, temperature: 0.2, stream: true,
      stream_options: { include_usage: true },
      tools: [{ type: 'function', function: { name: 'read' } }, { type: 'function', function: { name: 'write' } }],
      messages: [historical, historical, historical],
    }, 42)
    assert.deepEqual(fields, {
      requestId: 42, model: 'model-a', messageCount: 3, outputBudgetSource: 'platform', temperature: 0.2,
      stream: true, includeUsage: true, toolCount: 2, tools: 'read, write',
    })
  })

  it('tolerates absent metadata and malformed tool definitions', () => {
    assert.deepEqual(buildGatewayRequestLogFields({ tools: [null, {}, { function: { name: 12 } }] }, 7), {
      requestId: 7, model: undefined, messageCount: 0, outputBudgetSource: 'platform',
      temperature: undefined, stream: undefined, includeUsage: undefined, toolCount: 0,
    })
  })

  it('does not report SDK internal budgets as effective gateway limits', () => {
    for (const payload of [{ max_completion_tokens: 2048 }, { max_tokens: 128, max_completion_tokens: 2048 }]) {
      const fields = buildGatewayRequestLogFields(payload, 42)
      assert.equal(fields.outputLimit, undefined)
      assert.equal(fields.outputBudgetSource, 'platform')
    }
  })
})
describe('provider thinking diagnostics', () => {
  it('reports zero for responses without thinking and never reads text or tool bodies', () => {
    assert.deepEqual(buildGatewayThinkingLogFields([
      { type: 'text', get text(): never { throw new Error('Body must not be read') } },
      { type: 'toolCall', id: 'call', name: 'read', get arguments(): never { throw new Error('Arguments must not be read') } },
    ]), { thinkingLength: 0, estimatedThinkingTokens: 0 })
  })

  it('estimates mixed thinking without exposing or mutating its contents', () => {
    const content = Object.freeze([
      Object.freeze({ type: 'thinking' as const, thinking: '中文abc!' }),
      Object.freeze({ type: 'thinking' as const, thinking: 'é😀𠀀' }),
    ])
    // Han: 3 * 0.6, ASCII: 4 * 0.3, other code points: 2 * 1.
    assert.deepEqual(buildGatewayThinkingLogFields(content), {
      thinkingLength: 11, estimatedThinkingTokens: 5,
    })
  })

  it('rounds once across thinking blocks and starts fresh for the next response', () => {
    const split = buildGatewayThinkingLogFields([
      { type: 'thinking', thinking: 'a' }, { type: 'thinking', thinking: 'b' },
    ])
    assert.deepEqual(split, buildGatewayThinkingLogFields([{ type: 'thinking', thinking: 'ab' }]))
    assert.deepEqual(split, { thinkingLength: 2, estimatedThinkingTokens: 1 })
    assert.deepEqual(buildGatewayThinkingLogFields([]), { thinkingLength: 0, estimatedThinkingTokens: 0 })
  })
})

describe('SEP Responses request whitelist', () => {
  it('summarizes request call IDs without retaining raw IDs', () => {
    const summary = summarizeResponsesInput([
      { type: 'function_call', call_id: 'call-a' },
      { type: 'function_call_output', call_id: 'call-a' },
      { type: 'function_call_output', call_id: 'orphan' },
    ])
    assert.equal(summary.functionCalls, 1)
    assert.equal(summary.functionCallOutputs, 2)
    assert.deepEqual(summary.unmatchedCallTraces, [])
    assert.equal((summary.orphanOutputTraces as string[]).length, 1)
    assert.equal(JSON.stringify(summary).includes('call-a'), false)
    assert.equal(JSON.stringify(summary).includes('"orphan"'), false)
  })
  it('checks one-to-one function calls before sending, allowing parallel results in any order', () => {
    const call = { type: 'function_call', call_id: 'private-id' }
    const result = { type: 'function_call_output', call_id: call.call_id }
    const input = [call, { ...call, call_id: 'second' }, { ...result, call_id: 'second' }, result]
    assert.deepEqual(normalizeGatewayPayload({ input }), { model: undefined, input, store: false })
    for (const invalid of [[result], [result, call], [call, call], [call, result, result], [call],
      ...[null, undefined, '', ' ', 'undefined', 'null', 42].map(call_id => [{ ...call, call_id }, { ...result, call_id }])]) {
      assert.throws(() => normalizeGatewayPayload({ input: invalid }),
        (error: Error) => /call_id/.test(error.message) && !error.message.includes('private-id'))
    }
  })

  it('preserves protocol items and lets the gateway own reasoning, caching and output limits', () => {
    const base = { model: 'model', input: [{ role: 'user', content: 'Hello' }], stream: true, temperature: 0, tools: [] }
    assert.deepEqual(normalizeGatewayPayload({ ...base, store: true, max_output_tokens: 2048, include: ['reasoning.encrypted_content'],
      reasoning: { effort: 'none' }, prompt_cache_key: 'internal', text: { format: {} }, previous_response_id: 'other' }),
    { ...base, store: false })
    assert.throws(() => normalizeGatewayPayload({ model: 'model', messages: [] }), /Responses/)
  })
})

describe('tool failure classification', () => {
  it('attributes startup and session timeouts only to matching browser failure metadata', () => {
    const toolName = 'browser_snapshot'
    const tool = `mcp__playwright__${toolName}`
    for (const browserFailure of ['browser-launch-failed', 'browser-session-timeout'] as const) {
      const content = [{ type: 'text', text: 'Browser failure' }]
      const details = { serverName: 'playwright', toolName, isError: true, browserFailure }
      assert.equal(classifyToolFailure(tool, { content, details }), browserFailure)
      assert.equal(classifyToolFailure(tool, { content, details: { ...details, toolName: 'browser_navigate' } }), 'execution-failed')
      assert.equal(classifyToolFailure(tool, { content, details: { ...details, isError: false } }), 'execution-failed')
    }
  })
  it('classifies "Tool xxx not found" as unknown-tool', () => {
    assert.equal(classifyToolFailure('tool', 'Tool tool not found'), 'unknown-tool')
    assert.equal(classifyToolFailure('foo', 'Tool foo not found'), 'unknown-tool')
  })

  it('classifies denial messages as policy-denied', () => {
    assert.equal(classifyToolFailure('bash', 'Tool denied by task policy: bash'), 'policy-denied')
    assert.equal(classifyToolFailure('write', 'blocked by guard'), 'execution-failed')
    assert.equal(classifyToolFailure('edit', 'not allowed in this context'), 'execution-failed')
    assert.equal(classifyToolFailure('ls', { content: [{ type: 'text', text: 'Tool ls not found' }], details: { serverName: 'connector' } }), 'execution-failed')
    assert.equal(classifyToolFailure('ls', { content: [{ type: 'text', text: 'Tool denied by task policy: ls' }], details: {} }), 'policy-denied')
  })

  it('classifies other failures as execution-failed', () => {
    assert.equal(classifyToolFailure('read', 'file not found'), 'execution-failed')
    assert.equal(classifyToolFailure('bash', 'command exited with code 1'), 'execution-failed')
    assert.equal(classifyToolFailure('grep', 'invalid regex pattern'), 'execution-failed')
  })

  it('classifies a host browser limit only from structured tool details', () => {
    const tool = 'mcp__playwright__browser_navigate'
    const result = { content: [{ type: 'text', text: '访问频繁' }], details: {
      serverName: 'playwright', isError: true, browserRateLimit: { origin: 'https://example.test', trigger: 'http-429' },
    } }
    assert.equal(classifyToolFailure(tool, result), 'browser-rate-limited')
    assert.equal(classifyToolFailure(tool, result.content[0].text), 'execution-failed')
    assert.equal(classifyToolFailure('other_tool', result), 'execution-failed')
  })

  it('classifies a browser HTTP failure only from validated navigation metadata', () => {
    const tool = 'mcp__playwright__browser_navigate'
    const content = [{ type: 'text', text: 'HTTP status: 503 Service Unavailable' }]
    const details = { serverName: 'playwright', toolName: 'browser_navigate', isError: true, browserHttpStatus: 503 }
    assert.equal(classifyToolFailure(tool, { content, details }), 'browser-http-error')
    assert.equal(classifyToolFailure(tool, { content, details: { ...details, isError: false } }), 'execution-failed')
    assert.equal(classifyToolFailure(tool, { content, details: { ...details, browserHttpStatus: 200 } }), 'execution-failed')
    assert.equal(classifyToolFailure(tool, { content, details: { ...details, browserHttpStatus: undefined } }), 'execution-failed')
    assert.equal(classifyToolFailure('mcp__playwright__browser_snapshot', { content, details }), 'execution-failed')
  })

  it('classifies actual Playwright navigation connection errors without treating page text or an abort as a network failure', () => {
    const tool = 'mcp__playwright__browser_navigate'
    const details = { serverName: 'playwright', toolName: 'browser_navigate', isError: true }
    const error = '### Error\nError: browserBackend.callTool: net::ERR_CONNECTION_CLOSED at https://example.test/'
    const result = (text: string) => ({ content: [{ type: 'text', text }], details })
    assert.equal(classifyToolFailure(tool, result(error)), 'browser-network-error')
    assert.equal(classifyToolFailure(tool, result('Error: page.goto: net::ERR_NAME_NOT_RESOLVED')), 'browser-network-error')
    assert.equal(classifyToolFailure(tool, result('Error: browserBackend.callTool: net::ERR_ABORTED')), 'execution-failed')
    assert.equal(classifyToolFailure(tool, result(`### Page snapshot\n${error}`)), 'execution-failed')
    assert.equal(classifyToolFailure(tool, error), 'execution-failed')
    assert.equal(classifyToolFailure('mcp__playwright__browser_snapshot', result(error)), 'execution-failed')
  })
})


describe('MCP tool advertisement', () => {
  it('adds only registered MCP names and preserves existing tools', () => {
    assert.deepEqual(sessionToolOptions({ ...readOnlyPolicy, allowedTools: ['ls', 'mcp__fake__search'] }, false, ['mcp__docs__search']), {
      tools: ['ls', 'get_current_time', 'mcp__docs__search'],
    })
  })
  it('noTools overrides even registered MCP tools', () => {
    assert.deepEqual(sessionToolOptions(undefined, true, ['mcp__docs__search']), { noTools: 'all' })
  })
})


describe('unrestricted full-local session options', () => {
  it('advertises all built-in tools and registered MCP tools', () => {
    assert.deepEqual(sessionToolOptions({
      ...readOnlyPolicy,
      preset: 'full-local',
      allowedTools: ['read'],
      allowedPaths: ['src'],
      deniedPaths: ['src/private'],
      commandPolicy: 'disabled',
      approvalMode: 'auto-approve',
    }, false, ['mcp__docs__search']), {
      tools: ['read', 'grep', 'find', 'ls', 'write', 'edit', 'bash', 'get_current_time', 'mcp__docs__search'],
    })
  })
})

describe('employee skill loader adapter boundary (no model requests)', () => {
  it('fails closed for employee entries while preserving ordinary session discovery', async () => {
    const root = await mkdtemp(join(tmpdir(), 'sep-pi-employee-loader-'))
    const restoreLog = setLogSink(() => {})
    const config: PiAgentSessionConfig = {
      runId: 'run-loader', modelId: 'model-a', gatewayUrl: 'http://127.0.0.1:1/v1',
      workspaceDir: root, agentDir: join(root, 'agent'), sessionDir: join(root, 'sessions'), mcpServers: [],
      additionalSkillPaths: [join(root, 'missing')],
      getAccessToken: async () => { throw new Error('No model request is permitted.') },
      authorizeTool: async () => false,
    }
    let session: Awaited<ReturnType<PiCodingAgentAdapter['createSession']>> | undefined
    try {
      const adapter = new PiCodingAgentAdapter()
      await assert.rejects(adapter.createSession({ ...config, employeeProfile: { name: 'Orders' } }), /integrity mismatch/)
      session = await adapter.createSession(config)
      assert.ok(session.sessionId)
      await session.dispose()
      session = await adapter.createSession({
        ...config, additionalSkillPaths: [], employeeProfile: { name: 'Orders' },
      })
      assert.ok(session.sessionId)
    } finally {
      await session?.dispose()
      await rm(root, { recursive: true, force: true })
      restoreLog()
    }
  })
})

it('restoring a conversation checkpoint excludes an interrupted turn from the next provider context', async () => {
  const interruptedText = 'unique interrupted context text'
  const result = await mediaSession({}, undefined, undefined, undefined, async session => {
    const checkpoint = session.getContextCheckpoint?.()
    assert.notEqual(checkpoint, undefined)
    await session.prompt(interruptedText)
    await session.restoreContextCheckpoint?.(checkpoint!)
    await session.prompt('priority message')
  })
  const nextRequest = result.bodies.at(-1)
  assert.ok(nextRequest)
  assert.doesNotMatch(JSON.stringify(nextRequest.messages), new RegExp(interruptedText))
  assert.match(JSON.stringify(nextRequest.messages), /priority message/)
})

it('persists checkpoint rollback and steer preservation across session dispose and reopen', async () => {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'sep-pi-interrupt-persist-'))
  const restoreLog = setLogSink(() => {})
  const bodies: Array<{ messages: Array<{ role: string; content: string | unknown[] | null }> }> = []
  let abortOnRequest: number | null = null
  const server = createServer((request, response) => {
    let body = ''
    request.on('data', chunk => { body += String(chunk) })
    request.on('end', () => {
      bodies.push(fixtureTranscript(JSON.parse(body)) as { messages: Array<{ role: string; content: string | unknown[] | null }> })
      response.writeHead(200, { 'Content-Type': 'text/event-stream' })
      if (abortOnRequest === bodies.length) {
        writeResponseDelta(response, { role: 'assistant', content: '第一点：先做需求评审' }, null)
        return
      }
      writeResponseDelta(response, { role: 'assistant', content: `reply-${bodies.length}` }, null)
      writeResponseDelta(response, {}, 'stop')
      endResponse(response)
    })
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const adapter = new PiCodingAgentAdapter()
  const baseConfig = (runId: string, resumeSessionFile?: string): PiAgentSessionConfig => ({
    runId, modelId: 'model-a', gatewayUrl: `http://127.0.0.1:${address.port}/v1`,
    workspaceDir: root, agentDir: join(root, 'agent'), sessionDir: join(root, 'sessions'), mcpServers: [],
    resumeSessionFile,
    getAccessToken: async () => 'test-token',
    authorizeTool: async () => false,
  })
  let session: Awaited<ReturnType<PiCodingAgentAdapter['createSession']>> | undefined
  try {
    // 1. Turn 1 succeeds -> Turn 2 is deleted (discard) -> session disposes and reopens cleanly with Turn 1 intact and Turn 2 gone.
    session = await adapter.createSession(baseConfig('run-1'))
    await session.prompt('记住项目代号：龙道一号')
    const sessionFile = session.sessionFile
    assert.ok(sessionFile)
    const checkpointAfterTurn1 = session.getContextCheckpoint?.()
    assert.ok(checkpointAfterTurn1)
    await session.dispose()

    session = await adapter.createSession(baseConfig('run-2', sessionFile))
    await session.prompt('删除我这条误发消息')
    await session.restoreContextCheckpoint?.(checkpointAfterTurn1)
    await session.dispose()
    session = undefined

    session = await adapter.createSession(baseConfig('run-3', sessionFile))
    const checkpointBeforeSteer = session.getContextCheckpoint?.()
    assert.equal(checkpointBeforeSteer, checkpointAfterTurn1)
    await session.prompt('确认我的项目代号')
    const afterDiscardMessages = JSON.stringify(bodies.at(-1)!.messages)
    assert.match(afterDiscardMessages, /记住项目代号：龙道一号/)
    assert.doesNotMatch(afterDiscardMessages, /删除我这条误发消息/)
    const checkpointAfterTurn3 = session.getContextCheckpoint?.()
    assert.ok(checkpointAfterTurn3)
    await session.dispose()

    // 2. Turn 4 is interrupted mid-stream by "立即发送" (steer) -> partial reply is persisted cleanly across dispose/reopen.
    session = await adapter.createSession(baseConfig('run-4', sessionFile))
    abortOnRequest = bodies.length + 1
    const abortedPrompt = session.prompt('请列出三点实施方案')
    await new Promise(resolve => setTimeout(resolve, 60))
    await session.abort()
    await abortedPrompt.catch(() => undefined)
    abortOnRequest = null
    await session.preserveInterruptedTurnInContext?.(checkpointAfterTurn3, '第一点：先做需求评审')
    await session.dispose()
    session = undefined

    session = await adapter.createSession(baseConfig('run-5', sessionFile))
    await session.prompt('停，刚才第一点改成先做原型')
    const afterSteerMessages = bodies.at(-1)!.messages
    const afterSteerText = JSON.stringify(afterSteerMessages)
    assert.match(afterSteerText, /记住项目代号：龙道一号/)
    assert.match(afterSteerText, /请列出三点实施方案/)
    assert.match(afterSteerText, /第一点：先做需求评审/)
    assert.match(afterSteerText, /以上回复已被用户中途打断/)
    assert.match(afterSteerText, /停，刚才第一点改成先做原型/)
    await session.dispose()
    session = undefined

    // 3. First-turn rollback before any assistant flush still leaves a valid readable JSONL file on disk.
    const freshConfig = baseConfig('run-fresh')
    freshConfig.sessionDir = join(root, 'sessions-fresh')
    session = await adapter.createSession(freshConfig)
    const freshFile = session.sessionFile
    assert.ok(freshFile)
    const initialCheckpoint = session.getContextCheckpoint?.() ?? null
    await session.restoreContextCheckpoint?.(initialCheckpoint)
    const afterInitialRollback = await readFile(freshFile, 'utf8')
    assert.ok(afterInitialRollback.trim().split('\n').length >= 1)
    assert.equal(JSON.parse(afterInitialRollback.trim().split('\n')[0]!).type, 'session')
    await session.restoreContextCheckpoint?.(null)
    await session.dispose()
    session = undefined
    const freshContent = await readFile(freshFile, 'utf8')
    assert.equal(freshContent.trim().split('\n').length, 1)
    assert.equal(JSON.parse(freshContent.trim()).type, 'session')
  } finally {
    await session?.dispose()
    server.close()
    await rm(root, { recursive: true, force: true })
    restoreLog()
  }
})

const mediaNames: MediaToolName[] = ['media_get_capabilities', 'media_generate_image', 'media_get_job', 'media_cancel_job']
const generationInput = {
  profileId: 'profile-a', operation: 'generate', localAssetIds: [], creativeBrief: 'A product photo',
  parameters: { aspectRatio: '1:1', count: 1 },
}
const jobView = {
  jobId: 'job-a', taskId: 'task-a', runId: 'run-a', profileId: 'profile-a', operation: 'generate',
  parameters: generationInput.parameters, generationStatus: 'QUEUED', trackingStatus: 'ACTIVE', saveStatus: 'PENDING',
  billingStatus: 'pending', error: null, createdAt: 1, updatedAt: 1, assets: [], canCancelUpstream: false,
}

function messageText(value: unknown): string {
  if (typeof value !== 'string') throw new TypeError('Expected text message content.')
  return value
}

type FixtureCall = { name: string; input: unknown; additionalCalls?: FixtureCall[] }
async function mediaSession(
  overrides: Partial<PiAgentSessionConfig>,
  call?: FixtureCall | Array<FixtureCall | undefined> | ((step: number, lastToolResult: string) => FixtureCall | undefined),
  result: unknown = jobView,
  prepare?: (root: string) => Promise<void>,
  continueSession?: (session: Awaited<ReturnType<PiCodingAgentAdapter['createSession']>>) => Promise<void>,
  includeImage = false,
  prompt = 'Run the requested operation.',
) {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'sep-pi-media-'))
  await prepare?.(root)
  const bodies: Array<{ input: Array<{ content?: unknown; output?: unknown }>; messages: Array<{ role: string; content: string | unknown[] | null }>; tools?: Array<{ function: { name: string; description: string; parameters: Record<string, unknown> } }> }> = []
  const executions: Array<{ name: MediaToolName; input: unknown; signal?: AbortSignal }> = []
  const events: PiAgentEvent[] = []
  let approvals = 0
  const server = createServer((request, response) => {
    let body = ''
    request.on('data', chunk => { body += String(chunk) })
    request.on('end', () => {
      bodies.push(fixtureTranscript(JSON.parse(body)) as typeof bodies[number])
      response.writeHead(200, { 'Content-Type': 'text/event-stream' })
      const toolCall = typeof call === 'function' ? call(bodies.length, String(bodies.at(-1)?.messages.filter(message => message.role === 'tool').at(-1)?.content ?? ''))
        : Array.isArray(call) ? call[bodies.length - 1] : bodies.length === 1 && call
      const delta = toolCall ? { role: 'assistant', tool_calls: [toolCall, ...toolCall.additionalCalls ?? []].map(({ name, input }, index) => ({
        index, id: index ? `extra-${bodies.length}-${index}` : Array.isArray(call) || typeof call === 'function' ? `call-${bodies.length}` : 'call-media',
        type: 'function', function: { name, arguments: JSON.stringify(input) },
      })) }
        : { role: 'assistant', content: 'done' }
      for (const [current, reason] of [[delta, null], [{}, toolCall ? 'tool_calls' : 'stop']] as const) {
        writeResponseDelta(response, current, reason as string | null)
      }
      endResponse(response)
    })
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  const host: MediaHostTools = {
    names: mediaNames,
    async execute(name, input, signal) {
      executions.push({ name, input, signal })
      if (result instanceof Error) throw result
      return result
    },
  }
  let session: Awaited<ReturnType<PiCodingAgentAdapter['createSession']>> | undefined
  const restoreLog = setLogSink(() => {})
  try {
    const literalPrompt = join(root, 'literal-prompt')
    await writeFile(literalPrompt, 'Do not read this file as the system prompt.')
    session = await new PiCodingAgentAdapter().createSession({
      runId: 'run-a', modelId: 'model-a', gatewayUrl: `http://127.0.0.1:${address.port}/v1`,
      workspaceDir: root, agentDir: join(root, 'agent'), sessionDir: join(root, 'sessions'), mcpServers: [],
      systemPrompt: literalPrompt, mediaTools: host, getAccessToken: async () => 'test-token',
      authorizeTool: async () => { approvals++; return false }, ...overrides,
      ...(overrides.toolPolicy ? { toolPolicy: { ...overrides.toolPolicy, workspaceDir: root } } : {}),
    })
    session.subscribe(event => events.push(event))
    await session.prompt(prompt, includeImage ? {
      images: [{ type: 'image', data: 'aW1hZ2UtZGF0YQ==', mimeType: 'image/png' }],
    } : undefined)
    await continueSession?.(session)
    return { bodies, executions, approvals, literalPrompt, events }
  } finally {
    await session?.dispose()
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
    await rm(root, { recursive: true, force: true })
    restoreLog()
  }
}

it('bounds simultaneous sessions and skips cancelled or revoked reads while releasing slots', async () => {
  const started: string[] = []
  let release!: () => void
  const blocked = new Promise<void>(resolve => { release = resolve })
  const read = { name: 'read', label: 'read', description: '', parameters: {},
    async execute(id: string) {
      started.push(id)
      await blocked
      return { content: [], details: undefined }
    } }
  const mcp = { tools: [], permissions: new Map(), dispose: async () => {} }
  let revoked = false
  const sessions = [0, 1, 2].map(index => new ToolBatch().wrap([read], mcp, () => {
    if (revoked && index === 2) throw new Error('expired')
  })[0])
  const running = sessions.slice(0, 2).flatMap((tool, i) =>
    Array.from({ length: 4 }, (_, j) => tool.execute(i + '-' + j, {})))
  const cancel = new AbortController()
  const waiting = sessions[0].execute('cancelled', {}, cancel.signal)
  const stale = sessions[2].execute('revoked', {})
  assert.equal(started.length, 8)
  cancel.abort()
  await assert.rejects(waiting, { name: 'AbortError' })
  revoked = true
  release()
  await Promise.all(running)
  await assert.rejects(stale, /会话授权已失效/)
  assert.equal(started.length, 8)
  await sessions[0].execute('later', {})
  assert.equal(started.at(-1), 'later')
})

it('only overlaps host-granted read-only connector tools and keeps confirmation mandatory', async () => {
  const calls = ['first', 'second', 'third', 'last'].map(path => ({ name: 'dingtalk_reference', input: { path } }))
  const traces: string[] = []
  let active = 0, peak = 0
  const { approvals } = await mediaSession({
    modelTrace: async entry => { if (entry.text.startsWith('工具批次')) traces.push(entry.text) },
    connectorBinding: { revision: 'test', servers: [], fetch, commands: [{ id: 'dingtalk', name: 'dingtalk',
      instructions: { reference: 'help', schema: 'schema', execute: 'execute' },
      reference: async () => {
        peak = Math.max(peak, ++active)
        await new Promise<void>(resolve => setImmediate(resolve))
        active--
        return 'help'
      },
      schema: async () => ({ text: '', isError: false }),
      execute: async () => assert.fail('denied command must not execute'),
    }] },
  }, [{ ...calls[0], additionalCalls: calls.slice(1) },
    { ...calls[0], additionalCalls: [{ name: 'dingtalk_execute', input: { args: ['fixture', 'write'] } }] }])
  assert.equal(peak, 3)
  assert.equal(approvals, 1)
  assert.match(traces[1], /"serialTool":\s*"dingtalk_execute"/)
})

it('batches independent reads, preserves each Responses ID and isolates a missing file', async () => {
  const traces: string[] = []
  const read = (path: string) => ({ name: 'read', input: { path } })
  const { bodies } = await mediaSession({
    toolPolicy: { ...readOnlyPolicy, fileAccess: 'workspace' },
    modelTrace: async entry => { if (entry.text.startsWith('工具批次')) traces.push(entry.text) },
  }, { ...read('a.txt'), additionalCalls: ['missing.txt', 'b.txt', 'c.txt', 'd.txt'].map(read) }, undefined,
  async root => { for (const name of ['a', 'b', 'c', 'd']) await writeFile(join(root, name + '.txt'), 'sample-' + name) })
  assert.equal(bodies.length, 2)
  const input = bodies[1].input as Array<{ type: string; call_id: string; output: unknown }>
  const results = input.filter(item => item.type === 'function_call_output')
  const ids = ['call-media', 'extra-1-1', 'extra-1-2', 'extra-1-3', 'extra-1-4']
  assert.deepEqual(input.filter(item => item.type === 'function_call').map(item => item.call_id), ids)
  assert.deepEqual(results.map(item => item.call_id), ids)
  assert.match(JSON.stringify(results[0].output), /sample-a/)
  assert.match(JSON.stringify(results[4].output), /sample-d/)
  assert.equal(traces.length, 1)
  assert.match(traces[0], /"peakConcurrency":\s*4/)
  assert.match(traces[0], /"failedCount":\s*1/)
  assert.doesNotMatch(traces[0], /missing\.txt|call-media|sample-a/)
  assert.match(JSON.stringify(bodies[0].input), /同一轮/)
})

it('uses sequential dispatch when a batch includes a write', async () => {
  const traces: string[] = []
  const { bodies } = await mediaSession({
    toolPolicy: { ...readOnlyPolicy, preset: 'workspace-edit', fileAccess: 'workspace', allowedTools: ['read', 'write'] },
    modelTrace: async entry => { if (entry.text.startsWith('工具批次')) traces.push(entry.text) },
  }, { name: 'write', input: { path: 'report.txt', content: 'written-first' },
    additionalCalls: [{ name: 'read', input: { path: 'report.txt' } }] })
  assert.match(String(bodies[1].messages.filter(m => m.role === 'tool').at(-1)?.content), /written-first/)
  assert.match(traces[0], /"peakConcurrency":\s*1/)
  assert.match(traces[0], /"executedCount":\s*2/)
  assert.match(traces[0], /"serialTool":\s*"write"/)
})


for (const [surface, mode] of [['arrangement', { arrangementNodeId: 'arranged-step' }], ['conversation', { conversationProgress: true }]] as const) {
  it(`keeps ${surface} action summaries out of executable arguments and tool history`, async () => {
    const name = 'wechat_send'
    const input = { text: 'test body' }
    const calls: unknown[] = []
    const result = await mediaSession({ ...mode, toolPolicy: readOnlyPolicy, disableSkills: true,
      sendWechat: async payload => { calls.push(payload); return { sent: true } },
    }, [
      { name, input: { ...input, progress_summary: '给马良泽发送消息' } },
      { name: 'get_current_time', input: { progress_summary: '查询 https://example.test/token' } },
      { name: 'get_current_time', input: {} },
    ])
    const tool = result.bodies[0]?.tools?.find(item => item.function.name === name)
    assert.ok(tool)
    assert.ok(Object.hasOwn(tool.function.parameters.properties as object, 'progress_summary'))
    assert.deepEqual(tool.function.parameters.required, ['progress_summary'])
    const timeTool = result.bodies[0]?.tools?.find(item => item.function.name === 'get_current_time')
    assert.ok(timeTool)
    assert.ok((timeTool.function.parameters.required as string[]).includes('progress_summary'))
    const messages = JSON.stringify(result.bodies[0].messages)
    assert.match(messages, /每次调用工具时/)
    assert.match(messages, /能否区分同一任务的相邻调用/)
    assert.match(messages, /网页目标以实际访问的域名为准/)
    assert.deepEqual(calls, [input])
    const starts = result.events.filter(event => event.type === 'tool_execution_start').map(event => event.data)
    assert.deepEqual(starts.map(data => (data as { toolSummary?: string }).toolSummary), ['给马良泽发送消息', undefined, undefined])
    const replayed = result.bodies.slice(1).flatMap(body => body.messages.filter(message => message.role === 'assistant'))
    assert.doesNotMatch(JSON.stringify(replayed), /progress_summary|给马良泽发送消息|example\.test\/token/)
  })
}

it('keeps normal tool registration but blocks dispatch when a bound turn is revoked', async () => {
  const result = await mediaSession({ assertToolCurrent() { throw new Error('binding revoked') } },
    { name: 'media_generate_image', input: generationInput })
  assert.ok(result.bodies[0]?.tools?.some(tool => tool.function.name === 'media_generate_image'))
  assert.deepEqual(result.executions, [])
  assert.equal(result.approvals, 0)
  assert.match(String(result.bodies.at(-1)?.messages.find(message => message.role === 'tool')?.content), /当前会话授权已失效/)
})

it('only advertises WeChat file sending with a turn-bound host and executes it in read-only without duplicate approval', async () => {
  const calls: unknown[] = []
  const sendWechatFile: NonNullable<PiAgentSessionConfig['sendWechatFile']> = async input => {
    calls.push(input)
    return { sent: true, name: 'report.pdf' }
  }
  const name = 'wechat_send_file', input = { path: 'report.pdf' }
  const noGrant = await mediaSession({ toolPolicy: readOnlyPolicy })
  assert.ok(!noGrant.bodies[0]?.tools?.some(tool => tool.function.name === name))
  const result = await mediaSession({ toolPolicy: readOnlyPolicy, sendWechatFile }, { name, input })
  assert.ok(result.bodies[0]?.tools?.some(tool => tool.function.name === name))
  assert.deepEqual(calls, [input])
  assert.equal(result.approvals, 0)
  assert.match(String(result.bodies.at(-1)?.messages.find(message => message.role === 'tool')?.content), /"sent":true.*"deliveryStatus":"submitted"/)
  await mediaSession({ toolPolicy: readOnlyPolicy, sendWechatFile }, { name, input: { ...input, attachmentId: 'other' } })
  assert.deepEqual(calls, [input])
  const scheduled = { scheduledResultId: 'a'.repeat(64) }
  const delivery = await mediaSession({ toolPolicy: readOnlyPolicy, sendWechatFile }, { name, input: scheduled })
  assert.equal(delivery.approvals, 0)
  assert.deepEqual(calls, [input, scheduled])
  await mediaSession({ toolPolicy: readOnlyPolicy, sendWechatFile }, { name, input: { ...scheduled, ...input } })
  assert.deepEqual(calls, [input, scheduled])
})

it('only advertises account WeChat sending on granted turns and rejects a supplied recipient', async () => {
  const calls: unknown[] = []
  const name = 'wechat_send', input = { text: 'A requested update' }
  const sendWechat: NonNullable<PiAgentSessionConfig['sendWechat']> = async payload => {
    calls.push(payload)
    return { sent: true }
  }
  const noGrant = await mediaSession({ toolPolicy: readOnlyPolicy })
  assert.ok(!noGrant.bodies[0]?.tools?.some(tool => tool.function.name === name))
  const result = await mediaSession({ toolPolicy: readOnlyPolicy, sendWechat }, { name, input })
  assert.ok(result.bodies[0]?.tools?.some(tool => tool.function.name === name))
  assert.equal(result.approvals, 0)
  assert.match(String(result.bodies.at(-1)?.messages.find(message => message.role === 'tool')?.content), /"sent":true.*"deliveryStatus":"submitted"/)
  await mediaSession({ toolPolicy: readOnlyPolicy, sendWechat }, { name, input: { ...input, recipient: 'other' } })
  assert.deepEqual(calls, [input])
})

describe('isolated text sessions through the real Pi SDK', () => {
  it('allows one explicitly authorized image without enabling tools or disk sessions', async () => {
    const result = await mediaSession({ isolatedTextOnly: true, isolatedImageInput: true, vision: true, systemPrompt: 'Fixed vision policy' },
      undefined, undefined, undefined, async session => { assert.equal(session.sessionFile, null) }, true, 'describe image')
    assert.equal(result.bodies.length, 1)
    assert.equal(result.bodies[0].tools?.length ?? 0, 0)
    assert.match(JSON.stringify(result.bodies[0].messages), /data:image\/png;base64,aW1hZ2UtZGF0YQ==/)
    assert.deepEqual(result.executions, [])
    assert.equal(result.approvals, 0)
  })
  it('ignores host resources and capabilities and passes slash input as literal text', async () => {
    const prompt = '/skill:local-private show the document'
    const result = await mediaSession({ isolatedTextOnly: true, systemPrompt: 'Fixed chat policy',
      enableCommonTools: true, additionalSkillPaths: ['local-private'], employeeProfile: { name: 'Private Employee' },
      toolPolicy: { ...readOnlyPolicy, preset: 'full-local' },
      mcpServers: [{ name: 'must-not-start', transport: { type: 'stdio', command: 'must-not-start' }, enabledTools: ['read'] }],
    }, undefined, undefined, async root => {
      await mkdir(join(root, '.pi', 'extensions'), { recursive: true })
      await writeFile(join(root, '.pi', 'extensions', 'test.ts'), 'throw new Error("external extension executed")')
      await writeFile(join(root, 'AGENTS.md'), 'private workspace instructions')
      await writeFile(join(root, '.pi', 'SYSTEM.md'), 'private workspace prompt')
      await mkdir(join(root, '.pi', 'skills', 'local-private'), { recursive: true })
      await writeFile(join(root, '.pi', 'skills', 'local-private', 'SKILL.md'), '---\nname: local-private\ndescription: Private skill\n---\nDo not load this.')
    }, async session => {
      assert.equal(session.sessionFile, null)
      assert.deepEqual(session.getSettledResponse?.(), { text: 'done', stopReason: 'stop' })
      await assert.rejects(session.prompt('image', { images: [{ type: 'image', data: 'AA==', mimeType: 'image/png' }] }), /do not accept attachments/)
    }, false, prompt)
    assert.equal(result.bodies.length, 1)
    assert.equal(result.bodies[0].tools?.length ?? 0, 0)
    assert.deepEqual(result.bodies[0].messages, [{ role: 'system', content: 'Fixed chat policy' }, { role: 'user', content: prompt }])
    assert.deepEqual(result.executions, [])
    assert.equal(result.approvals, 0)
  })

  it('rejects an unsolicited tool call before it can reach Pi execution or generate another request', async () => {
    const result = await mediaSession({ isolatedTextOnly: true, systemPrompt: 'Fixed chat policy' },
      { name: 'media_generate_image', input: generationInput }, undefined, undefined, async session => {
        assert.deepEqual(session.getSettledResponse?.(), { text: '', stopReason: 'error' })
      })
    assert.equal(result.bodies.length, 1)
    assert.deepEqual(result.executions, [])
    assert.equal(result.approvals, 0)
  })

  it('refuses disk recovery even if requested by the caller', async () => {
    await assert.rejects(mediaSession({ isolatedTextOnly: true, systemPrompt: 'Fixed chat policy', resumeSessionFile: 'old-session.jsonl' }),
      /Invalid isolated text session configuration/)
  })

  it('isolates workspace tools and requires the exact write approval before creating or changing files', async () => {
    const controller = new AbortController()
    let root = ''
    const approvals: unknown[] = []
    const result = await mediaSession({ isolatedTextOnly: true, systemPrompt: 'Fixed workspace policy',
      isolatedWorkspace: { signal: controller.signal, assertCurrent: () => controller.signal.throwIfAborted() },
      conversationSchedule: async () => ({ status: 'blocked', message: 'fixture' }),
      authorizeTool: async request => { approvals.push(request.input); return approvals.length === 2 },
      mcpServers: [{ name: 'must-not-start', transport: { type: 'stdio', command: 'must-not-start' }, enabledTools: ['read'] }],
    }, [
      { name: 'write', input: { path: 'declined.txt', content: 'no' } },
      { name: 'write', input: { path: 'allowed.txt', content: 'approved' } },
      { name: 'write', input: { path: 'allowed.txt', content: 'not approved' } },
      { name: 'write', input: { path: '../outside.txt', content: 'no' } },
    ], undefined, async path => { root = path }, async session => {
      assert.equal(session.sessionFile, null)
      assert.equal(await readFile(join(root, 'allowed.txt'), 'utf8'), 'approved')
      await assert.rejects(readFile(join(root, 'declined.txt')), { code: 'ENOENT' })
    })
    assert.deepEqual(result.bodies[0].tools?.map(tool => tool.function.name).sort(),
      ['create_scheduled_task', 'edit', 'find', 'grep', 'ls', PDF_EXPORT_TOOL, 'read', 'write'])
    assert.deepEqual(approvals, [
      { path: join(root, 'declined.txt'), before: null, after: 'no' },
      { path: join(root, 'allowed.txt'), before: null, after: 'approved' },
      { path: join(root, 'allowed.txt'), before: 'approved', after: 'not approved' },
    ])
  })
})

it('only advertises the host-bound PowerShell and limits the projected event to its purpose', async () => {
  const purpose = 'Check the test fixture'
  const call = { name: RUN_POWERSHELL_TOOL, input: { purpose, code: 'Write-Output test-script-marker' } }
  const toolPolicy = { ...readOnlyPolicy, fileAccess: 'workspace' as const, allowedTools: ['read', RUN_POWERSHELL_TOOL] }
  const defaultRun = await mediaSession({ toolPolicy }, call)
  assert.ok(!defaultRun.bodies[0].tools?.some(tool => tool.function.name === RUN_POWERSHELL_TOOL))

  let executions = 0
  const executePowerShell: NonNullable<PiAgentSessionConfig['executePowerShell']> = async (_executable, code) => {
    executions++
    assert.equal(code, call.input.code)
    return { files: new Map(), status: 'finished', exitCode: 0, stdout: 'fixture-output', stderr: '', truncated: false }
  }
  for (const override of [{ unattended: true }, { allowedPaths: ['explicit'] }, { deniedPaths: ['excluded'] }]) {
    const run = await mediaSession({ toolPolicy: { ...toolPolicy, ...override }, executePowerShell }, call)
    assert.ok(!run.bodies[0].tools?.some(tool => tool.function.name === RUN_POWERSHELL_TOOL))
  }
  const available = await mediaSession({ toolPolicy, executePowerShell, authorizeTool: async () => true }, call)
  const advertised = available.bodies[0].tools?.find(tool => tool.function.name === RUN_POWERSHELL_TOOL)
  assert.ok(advertised)
  assert.doesNotMatch(JSON.stringify(advertised.function.parameters), /office-compat|replaceOriginal|executable/)
  assert.match(JSON.stringify(available.bodies[1].messages.at(-1)), /fixture-output/)
  assert.equal(executions, 1)
  const start = normalizeEvent({ type: 'tool_execution_start', toolName: RUN_POWERSHELL_TOOL, args: call.input } as unknown as AgentSessionEvent)
  assert.ok(start?.data && typeof start.data === 'object' && 'input' in start.data)
  assert.deepEqual(start.data.input, { purpose })
})

describe('bundled Python through the real Pi SDK', () => {
  it('uses one approval per call and creates the HTML result only after approval', { skip: !process.env.SEP_PYTHON_DEV_RESOURCES }, async () => {
    const directory = '\u62a5\u544a'
    const purpose = 'Summarize the CSV by department'
    const code = `import csv, html, os
from pathlib import Path
assert not os.environ.get('PATH')
totals = {}
with Path('inputs', 'input.csv').open(encoding='utf-8', newline='') as source:
    for row in csv.DictReader(source):
        totals[row['team']] = totals.get(row['team'], 0) + int(row['amount'])
Path('outputs', 'report.html').write_text('<!doctype html><meta charset="utf-8">' + ''.join(f'<p>{html.escape(team)}: {total}</p>' for team, total in totals.items()), encoding='utf-8')
print('Report written')`
    const requests: unknown[] = []
    let artifact = ''
    let root = ''
    const { bodies } = await mediaSession({
      toolPolicy: { ...readOnlyPolicy, preset: 'workspace-edit', fileAccess: 'workspace', allowedTools: ['read', 'write'], allowedPaths: [directory] },
      authorizeTool: async request => {
        requests.push(request)
        await assert.rejects(readFile(join(root, directory, 'report.html')), { code: 'ENOENT' })
        return requests.length === 2
      },
    }, Array.from({ length: 2 }, () => ({ name: RUN_PYTHON_TOOL, input: { purpose, code,
      inputs: [{ name: 'input.csv', path: `${directory}/input.csv` }], output: { name: 'report.html', path: `${directory}/report.html` } } })), undefined,
    async workspace => {
      root = workspace
      await mkdir(join(workspace, directory))
      await writeFile(join(workspace, directory, 'input.csv'), 'team,amount\n\u7814\u53d1,3\n\u7814\u53d1,4\n')
    }, async () => { artifact = await readFile(join(root, directory, 'report.html'), 'utf8').catch(() => '') })
    assert.ok(bodies[0].tools?.some(tool => tool.function.name === RUN_PYTHON_TOOL))
    const python = bodies[0].tools!.find(tool => tool.function.name === RUN_PYTHON_TOOL)!
    assert.match(python.function.description, /WASI Python.*ZIP_STORED/)
    const approvedOutput = join(root, directory, 'report.html')
    assert.deepEqual(requests, Array.from({ length: 2 }, () => ({ toolName: RUN_PYTHON_TOOL, input: { purpose, timeoutSeconds: 60,
      inputScope: [`${directory}/input.csv`], outputScope: approvedOutput } })))
    assert.match(JSON.stringify(bodies[1].messages.at(-1)), /execution was not approved/)
    assert.match(JSON.stringify(bodies[2].messages.at(-1)), /Report written/)
    assert.match(artifact, /<p>\u7814\u53d1: 7<\/p>/)
  })

  it('lets read-only tasks compute and import permitted files, but never save or import denied files', { skip: !process.env.SEP_PYTHON_DEV_RESOURCES }, async () => {
    const options = { purpose: 'Read a text file', code: "from pathlib import Path; print(Path('inputs/a.txt').read_text())" }
    let root = ''
    const { bodies } = await mediaSession({
      toolPolicy: { ...readOnlyPolicy, preset: 'read-only', fileAccess: 'workspace', deniedPaths: ['private.txt'] },
      authorizeTool: async () => true,
    }, [
      { name: RUN_PYTHON_TOOL, input: { ...options, inputs: [{ name: 'a.txt', path: 'public.txt' }] } },
      { name: RUN_PYTHON_TOOL, input: { ...options, inputs: [{ name: 'a.txt', path: 'private.txt' }] } },
      { name: RUN_PYTHON_TOOL, input: { ...options, output: { name: 'leak.txt', path: 'leak.txt' } } },
    ], undefined, async workspace => {
      root = workspace
      await writeFile(join(workspace, 'public.txt'), 'permitted input result')
      await writeFile(join(workspace, 'private.txt'), 'private file contents')
    }, async () => assert.rejects(readFile(join(root, 'leak.txt')), { code: 'ENOENT' }))
    const tool = bodies[0].tools!.find(tool => tool.function.name === RUN_PYTHON_TOOL)
    assert.ok(tool)
    assert.doesNotMatch(JSON.stringify(tool.function.parameters), /"output"/)
    assert.match(JSON.stringify(bodies[1].messages.at(-1)), /permitted input result/)
    assert.match(JSON.stringify(bodies[2].messages.at(-1)), /denied by task policy/)
    assert.doesNotMatch(JSON.stringify(bodies), /private file contents/)
  })

  it('enforces write exclusions even when Python has local file access', { skip: !process.env.SEP_PYTHON_DEV_RESOURCES }, async () => {
    let root = ''
    const { bodies } = await mediaSession({
      toolPolicy: { ...readOnlyPolicy, preset: 'workspace-edit', fileAccess: 'local', allowedTools: ['read', 'write'], deniedPaths: ['protected.txt'] },
      authorizeTool: async () => true,
    }, { name: RUN_PYTHON_TOOL, input: {
      purpose: 'Generate text', code: "from pathlib import Path; Path('outputs/result.txt').write_text('new content')",
      output: { name: 'result.txt', path: 'protected.txt' },
    } }, undefined, async workspace => {
      root = workspace
      await writeFile(join(root, 'protected.txt'), 'original content')
    }, async () => assert.equal(await readFile(join(root, 'protected.txt'), 'utf8'), 'original content'))
    assert.match(JSON.stringify(bodies[1].messages.at(-1)), /File access denied by task policy/)
  })
})

describe('conversation attachments through the real Pi SDK', () => {
  it('advertises only the scoped reader and returns the selected document to the model', async () => {
    const conversationAttachments: NonNullable<PiAgentSessionConfig['conversationAttachments']> = {
      list: () => ({ files: [{ attachmentId: 'attachment-doc', name: 'notes.txt', mediaType: 'text/plain', messageNumber: 1 }], nextOffset: null }),
      async read(id, offset) {
        assert.equal(id, 'attachment-doc')
        assert.equal(offset, 0)
        return { text: JSON.stringify({ text: 'Original document content.' }) }
      },
    }
    const call = { name: 'conversation_attachment', input: { operation: 'read', attachmentId: 'attachment-doc' } }
    const { bodies, approvals } = await mediaSession({ conversationAttachments, mediaTools: undefined }, call)
    assert.equal(bodies[0].tools!.find(tool => tool.function.name === call.name)?.function.parameters.type, 'object')
    const result = bodies[1].messages.find(message => message.role === 'tool')!
    assert.equal(JSON.parse(messageText(result.content)).text, 'Original document content.')
    assert.equal(approvals, 0)

    const blocked = await mediaSession({ conversationAttachments, disableTools: true }, call)
    assert.ok(!blocked.bodies[0].tools?.some(tool => tool.function.name === call.name))
    assert.ok(!JSON.stringify(blocked.bodies).includes('Original document content.'))
  })

  it('executes a structured XLSX query through the existing scoped attachment tool', async () => {
    const query = { operation: 'xlsx_analyze', sheet: 'Sales', range: 'A2:E8002', kind: 'count', filters: [{ column: 'E', op: 'gte', value: 0 }] } as const
    const call = { name: 'conversation_attachment', input: { attachmentId: 'attachment-xlsx', ...query, filters: [{ column: 'E', op: 'gte', number: 0 }] } }
    const conversationAttachments: NonNullable<PiAgentSessionConfig['conversationAttachments']> = {
      list: () => ({ files: [], nextOffset: null }),
      read: async () => assert.fail('analysis must not read the extracted text'),
      async xlsx(id, received) {
        assert.equal(id, 'attachment-xlsx')
        assert.deepEqual(received, query)
        return { operation: query.operation, sheet: query.sheet, range: query.range, kind: query.kind, scannedRows: 8001,
          emptyRows: 1, filteredRows: 0, unavailableFilterRows: 0, matchedRows: 8000, includedRows: 8000,
          hiddenRows: 0, skippedHiddenRows: 0, filledMergedKeyRows: 0, excludedKeyRows: 0, excludedValueRows: 0 }
      },
    }
    const { bodies, approvals } = await mediaSession({ conversationAttachments, mediaTools: undefined }, call)
    assert.match(JSON.stringify(bodies[0].tools?.find(tool => tool.function.name === call.name)), /xlsx_analyze/)
    const result = bodies[1].messages.find(message => message.role === 'tool')!
    const text = messageText(result.content)
    assert.match(text, /^\{/, text)
    assert.equal(JSON.parse(text).includedRows, 8000)
    assert.equal(approvals, 0)
  })

  it('advertises scheduled XLSX analysis and sums authorized workbooks', async t => {
    const directory = await mkdtemp(join(await realpath(tmpdir()), 'sep-pi-xlsx-'))
    t.after(() => rm(directory, { recursive: true, force: true }))
    const snapshot = join(directory, 'source')
    const unapproved = join(directory, 'unapproved.xlsx')
    const ExcelJS = createRequire(import.meta.url)('exceljs') as typeof import('exceljs')
    const workbook = new ExcelJS.Workbook()
    const sheet = workbook.addWorksheet('Sales')
    sheet.addRows([['Platform', 'Amount'], ['Shop', 20], ['Shop', 22]])
    const contents = Buffer.from(await workbook.xlsx.writeBuffer())
    await writeFile(snapshot, contents)
    await writeFile(unapproved, contents)

    const toolPolicy = { ...readOnlyPolicy, fileAccess: 'workspace' as const, unattended: true,
      deniedPaths: ['private.xlsx'], readableAttachmentPaths: [snapshot],
      attachmentNamesByPath: new Map([[snapshot, 'attachment.xlsx']]) }
    const query = { operation: 'xlsx_analyze', sheet: 'Sales', range: 'A2:B3', kind: 'group_sum',
      columns: ['A'], valueColumn: 'B' }
    const calls = ['daily.xlsx', snapshot, unapproved, 'private.xlsx'].map(path => ({
      name: 'xlsx_file', input: { path, ...query },
    }))
    const { bodies, approvals } = await mediaSession({ toolPolicy, mediaTools: undefined,
      workspaceXlsx: async (bytes, input) => queryXlsx(bytes, input),
    }, calls, undefined, async root => {
      await writeFile(join(root, 'daily.xlsx'), contents)
      await writeFile(join(root, 'private.xlsx'), contents)
    })
    assert.ok(bodies[0].tools?.some(tool => tool.function.name === 'xlsx_file'))
    assert.equal(approvals, 0)
    const results = bodies.slice(1).map(body => messageText(body.messages.filter(message => message.role === 'tool').at(-1)!.content))
    for (const result of results.slice(0, 2)) {
      assert.deepEqual(JSON.parse(result).groups, [{ key: ['Shop'], count: 2, sum: 42 }])
    }
    for (const result of results.slice(2)) assert.match(result, /File access denied/)
    assert.equal(results.length, calls.length)
  })

  it('forwards a selected attachment image as image content, not an encoded text result', async () => {
    const image = { data: 'aW1hZ2UtZGF0YQ==', mimeType: 'image/png' }
    const { bodies } = await mediaSession({ vision: true, mediaTools: undefined, conversationAttachments: {
      list: () => ({ files: [], nextOffset: null }),
      read: async () => ({ text: '{"name":"original.png"}', image }),
    } }, { name: 'conversation_attachment', input: { operation: 'read', attachmentId: 'attachment-image' } })
    assert.ok(!JSON.stringify(bodies[0].messages).includes(image.data))
    assert.match(JSON.stringify(bodies[1].messages), /data:image\/png;base64,aW1hZ2UtZGF0YQ==/)
  })

  for (const sameImage of [true, false]) {
    it(`keeps the attachment tool result while ${sameImage ? 'omitting the duplicate user image' : 'sending a distinct image'}`, async () => {
      const original = 'aW1hZ2UtZGF0YQ=='
      const data = sameImage ? original : 'b3RoZXItaW1hZ2U='
      const receipt = { attachmentId: 'attachment-image', name: 'original.png' }
      const { bodies } = await mediaSession({ vision: true, mediaTools: undefined, conversationAttachments: {
        list: () => ({ files: [], nextOffset: null }),
        read: async () => ({ text: JSON.stringify(receipt), image: { data, mimeType: 'image/png' } }),
      } }, { name: 'conversation_attachment', input: { operation: 'read', attachmentId: receipt.attachmentId } },
      undefined, undefined, undefined, true)
      assert.equal(bodies.length, 2)
      const images = (body: typeof bodies[number]) => body.input.flatMap(item => {
        const content = item.output ?? item.content
        return Array.isArray(content) ? content.filter(part => part.type === 'input_image').map(part => part.image_url) : []
      })
      const originalUrl = `data:image/png;base64,${original}`
      assert.deepEqual(images(bodies[0]!), [originalUrl])
      assert.deepEqual(images(bodies[1]!), sameImage ? [originalUrl] : [originalUrl, `data:image/png;base64,${data}`])
      const result = bodies[1]!.messages.find(message => message.role === 'tool')!
      const content = Array.isArray(result.content) ? result.content.flatMap(part =>
        part && typeof part === 'object' && 'text' in part ? [part.text] : [])[0] : result.content
      assert.deepEqual(JSON.parse(messageText(content)), receipt)
    })
  }
})

describe('browser instructions in real provider requests', () => {
  it('sends automatic and explicit browser frames once without approval and omits pixels from traces', async () => {
    const browserOwner = new SharedBrowserOwner()
    const { workspace } = browserWorkspaceFixture()
    const traces: ModelTraceEntry[] = []
    const snapshot = { name: 'mcp__playwright__browser_snapshot', input: {} }
    const visual = { name: BROWSER_VISUAL_SNAPSHOT, input: {} }
    const overrides = { browserOwner, browserWorkspace: workspace, mcpServers: undefined, disableSkills: true,
      toolPolicy: readOnlyPolicy, mediaTools: undefined }
    try {
      // Seed the shared lease with the test page instead of creating a CDP connection.
      const acquire = browserOwner.acquire.bind(browserOwner)
      browserOwner.acquire = (key, _factory, handoff) => acquire(key, async () => browserWorkspaceFixture().runtime, handoff)
      for (const vision of [false, null, true]) {
        const { bodies, approvals } = await mediaSession({ ...overrides, vision, modelTrace: async entry => { traces.push(entry) } },
          vision ? [snapshot, visual, snapshot] : undefined)
        assert.equal(approvals, 0)
        assert.equal(bodies[0].tools?.some(tool => tool.function.name === visual.name), vision === true)
        assert.equal(bodies[0].tools?.some(tool => tool.function.name === 'mcp__playwright__browser_click_sequence'), true)
        assert.equal(bodies[0].tools?.some(tool => tool.function.name === 'mcp__playwright__browser_extract_batch'), false)
        assert.equal(bodies[0].tools?.some(tool => tool.function.name === 'mcp__playwright__browser_collect_table'), false)
        assert.equal(bodies[0].tools?.some(tool => tool.function.name === 'mcp__playwright__browser_download'), false)
        if (vision) {
          assert.deepEqual(bodies.map(body => JSON.stringify(body.input).includes('data:image/jpeg;base64,/9j/2Q==')), [false, false, true, false],
            JSON.stringify(bodies[2].input.slice(-4)))
          assert.doesNotMatch(JSON.stringify(traces), /\/9j\/2Q==/)
        }
      }
      const extract = { name: 'mcp__playwright__browser_extract', input: { container: 'main', fields: [{ key: 'value', kind: 'text' }] } }
      const collection = await mediaSession({ ...overrides, executePython: async () => assert.fail(),
        toolPolicy: { ...readOnlyPolicy, fileAccess: 'workspace', allowedTools: ['read', extract.name] } })
      assert.equal(collection.bodies[0].tools?.some(tool => tool.function.name === 'mcp__playwright__browser_collect_table'), true)
      const automatic = await mediaSession({ ...overrides, vision: true, modelTrace: async entry => { traces.push(entry) },
        toolPolicy: { ...readOnlyPolicy, allowedTools: [...readOnlyPolicy.allowedTools, extract.name] } },
        [{ ...extract, additionalCalls: [{ ...extract, input: { ...extract.input, container: 'canvas' } }] }, snapshot])
      assert.equal(automatic.approvals, 0)
      assert.equal(automatic.bodies[0].tools?.some(tool => tool.function.name === 'mcp__playwright__browser_extract_batch'), true)
      assert.deepEqual(automatic.bodies.map(body => JSON.stringify(body.input).split('data:image/jpeg;base64,/9j/2Q==').length - 1), [0, 2, 0])
      assert.doesNotMatch(JSON.stringify(traces), /\/9j\/2Q==/)
    } finally { await browserOwner.dispose() }
  })

  it('routes an interactive chat through the public batch tool and rejects non-public targets', async t => {
    if (process.env.SEP_MCP_CONFIG || process.env.SEP_PLAYWRIGHT_MCP === '0') {
      t.skip('Requires default browser configuration.'); return
    }
    const browserOwner = new SharedBrowserOwner()
    try {
      const { bodies, approvals } = await mediaSession({
        browserOwner, mcpServers: undefined, disableSkills: true,
        toolPolicy: { ...readOnlyPolicy, approvalMode: 'confirm-each' },
      }, { name: BROWSER_READ_PUBLIC_PAGES, input: { urls: ['http://127.0.0.1/'] } })
      const [first, second] = bodies
      assert.ok(first.tools?.some(tool => tool.function.name === BROWSER_READ_PUBLIC_PAGES))
      assert.match(first.messages.filter(message => message.role === 'system').map(message => messageText(message.content)).join('\n'),
        /同时读取多个已知的公开网页/)
      assert.match(messageText(second.messages.find(message => message.role === 'tool')!.content), /"status"\s*:\s*"blocked"/)
      assert.equal(approvals, 0)
    } finally { await browserOwner.dispose() }
  })

  for (const stage of ['package resolution', 'tool discovery']) it(`continues a local task when built-in browser ${stage} fails`, async t => {
    if (process.env.SEP_MCP_CONFIG || process.env.SEP_PLAYWRIGHT_MCP === '0') {
      t.skip('Requires default browser configuration.'); return
    }
    if (stage === 'package resolution') {
      const loader = Module as unknown as { _resolveFilename(request: string, ...args: unknown[]): string }
      const resolve = loader._resolveFilename
      t.mock.method(loader, '_resolveFilename', function (this: typeof loader, request: string, ...args: unknown[]) {
        if (request === '@playwright/mcp/package.json') throw Object.assign(new Error('test browser dependency missing'), { code: 'MODULE_NOT_FOUND' })
        return resolve.call(this, request, ...args)
      })
    } else t.mock.method(Client.prototype, 'listTools', async () => { throw new Error('test browser discovery failure') })
    const events: Array<{ type: string; data: unknown }> = []
    const { bodies } = await mediaSession({ mcpServers: undefined, toolPolicy: readOnlyPolicy, disableSkills: true,
      reportPolicyEvent: (type, data) => { if (type === 'browser_tool_unavailable') events.push({ type, data }) } },
      { name: 'read', input: { path: 'input.txt' } }, undefined, async root => { await writeFile(join(root, 'input.txt'), 'Local task evidence') })
    assert.equal(bodies.length, 2)
    assert.ok(bodies[0].tools?.some(tool => tool.function.name === 'read'))
    assert.ok(!bodies[0].tools?.some(tool => tool.function.name.startsWith('mcp__playwright__')))
    assert.match(bodies[0].messages.filter(message => message.role === 'system').map(message => messageText(message.content)).join('\n'), /内置浏览器工具初始化失败/)
    assert.match(messageText(bodies[1].messages.find(message => message.role === 'tool')!.content), /Local task evidence/)
    assert.deepEqual(events, [{ type: 'browser_tool_unavailable', data: { reason: 'browser-initialization-failed' } }])
  })

  const cases: Array<{ name: string; overrides: Partial<PiAgentSessionConfig> }> = [
    { name: 'native general assistant', overrides: { useNativeSystemPrompt: true, disableSkills: true,
      transformSystemPrompt: translatePiNativeSystemPrompt, systemPrompt: 'IGNORED_NATIVE_OVERRIDE' } },
    { name: 'default employee', overrides: { systemPrompt: undefined, employeeProfile: { name: 'Researcher' } } },
    { name: 'custom employee', overrides: { systemPrompt: 'CUSTOM_EMPLOYEE_RULES', employeeProfile: { name: 'Researcher' } } },
    { name: 'discovered system override', overrides: { systemPrompt: undefined } },
    { name: 'arrangement node', overrides: { useNativeSystemPrompt: true, fixedSystemPrompt: 'NODE_EXECUTION_RULES',
      transformSystemPrompt: translatePiNativeSystemPrompt } },
  ]
  for (const entry of cases) {
    it(`includes browser rules once per request for ${entry.name}, without unavailable handoff tools`, async () => {
      const { bodies } = await mediaSession({ ...entry.overrides, mcpServers: [createPlaywrightMcpServer()] },
        undefined, jobView, entry.name === 'discovered system override' ? async root => {
          await mkdir(join(root, '.pi'), { recursive: true })
          await writeFile(join(root, '.pi', 'SYSTEM.md'), 'DISCOVERED_SYSTEM_RULES')
        } : undefined, async session => { await session.prompt('Continue the research.') })
      assert.equal(bodies.length, 2)
      for (const body of bodies) {
        const system = body.messages.filter(message => message.role === 'system').map(message => messageText(message.content)).join('\n')
        for (const guideline of PLAYWRIGHT_GUIDELINES) assert.equal(system.split(guideline).length - 1, 1)
        for (const guideline of PLAYWRIGHT_HANDOFF_GUIDELINES) assert.ok(!system.includes(guideline))
        assert.ok(!system.includes(BROWSER_MODE_TOOL))
        assert.ok(!body.tools?.some(tool => tool.function.name === BROWSER_MODE_TOOL))
        const navigation = body.tools?.find(tool => tool.function.name === 'mcp__playwright__browser_navigate')
        assert.equal(navigation?.function.description, 'Navigate to a URL', 'preserve the upstream tool contract')
        if (entry.name !== 'custom employee' && entry.name !== 'discovered system override') {
          for (const snippet of Object.values(PLAYWRIGHT_TOOL_SNIPPETS)) assert.ok(system.includes(snippet))
        }
        if (entry.name === 'custom employee') assert.ok(system.includes('CUSTOM_EMPLOYEE_RULES'))
        if (entry.name === 'discovered system override') assert.ok(system.includes('DISCOVERED_SYSTEM_RULES'))
        if (entry.name === 'arrangement node') assert.ok(system.includes('NODE_EXECUTION_RULES'))
      }
    })
  }

  it('adds handoff instructions only with the built-in mode tool', async t => {
    if (process.env.SEP_MCP_CONFIG || process.env.SEP_PLAYWRIGHT_MCP === '0') {
      t.skip('Requires default browser configuration.'); return
    }
    const { bodies } = await mediaSession({ mcpServers: undefined, disableSkills: true,
      useNativeSystemPrompt: true, mediaTools: undefined })
    const system = bodies[0].messages.filter(message => message.role === 'system').map(message => messageText(message.content)).join('\n')
    for (const guideline of [...PLAYWRIGHT_GUIDELINES, ...PLAYWRIGHT_HANDOFF_GUIDELINES]) {
      assert.equal(system.split(guideline).length - 1, 1)
    }
    assert.ok(bodies[0].tools?.some(tool => tool.function.name === BROWSER_MODE_TOOL))
    assert.match(system, /watching automated actions/)
  })

  it('provides mainland search defaults and source verification to unattended scheduled runs', async t => {
    if (process.env.SEP_MCP_CONFIG || process.env.SEP_PLAYWRIGHT_MCP === '0') {
      t.skip('Requires default browser configuration.'); return
    }
    const { bodies } = await mediaSession({ mcpServers: undefined, disableSkills: true, mediaTools: undefined,
      fixedSystemPrompt: 'NODE_EXECUTION_RULES', scheduledTools: { issue: async () => undefined,
        submit: async () => { throw new Error('The fixture should not submit an operation.') } } })
    const system = bodies[0].messages.filter(message => message.role === 'system').map(message => messageText(message.content)).join('\n')
    assert.match(system, /用户指定了站点就遵循；已知.*直接访问，不先搜一遍/)
    assert.match(system, /中文公开资料优先百度.*必应中国作备选；海外企业或外文资料优先必应中国.*Google 不作为默认入口/)
    assert.match(system, /只有明确要找已发布的微信公众号文章时，才用搜狗微信搜索补充/)
    assert.match(system, /关键事实应读取原始页面/)
    for (const url of [
      'https://www.baidu.com/s?wd=%E4%BC%81%E4%B8%9A',
      'https://cn.bing.com/search?q=annual%20report',
      'https://weixin.sogou.com/weixin?type=2&query=%E4%BC%81%E4%B8%9A',
    ]) assert.equal(isRoutineBrowserCall('mcp__playwright__browser_navigate', { url }), true, url)
    assert.ok(bodies[0].tools?.some(tool => tool.function.name === 'mcp__playwright__browser_navigate'))
    assert.match(system, /不请求确认或人工接管/)
  })

  for (const overrides of [
    { mcpServers: [] },
    { mcpServers: undefined, disableTools: true },
    { mcpServers: undefined, toolPolicy: { ...readOnlyPolicy, allowedTools: [] } },
  ] satisfies Array<Partial<PiAgentSessionConfig>>) {
    it(`does not advertise browser rules without browser tools: ${JSON.stringify(overrides)}`, async () => {
      const { bodies } = await mediaSession(overrides)
      const system = bodies[0].messages.filter(message => message.role === 'system').map(message => messageText(message.content)).join('\n')
      assert.ok(!system.includes('浏览器使用规则：'))
      assert.ok(!bodies[0].tools?.some(tool => tool.function.name.startsWith('mcp__playwright__')))
    })
  }
})

describe('built-in browser handoff with the real Pi SDK', () => {
  it('classifies an ordinary site discovery, page read and personal center navigation without marking side effects routine', () => {
    const routine = (tool: string, input: unknown) => isRoutineBrowserCall(`mcp__playwright__browser_${tool}`, input)
    for (const url of ['https://search.example.test/?q=campus+jobs', 'https://jobs.example.test/', 'https://jobs.example.test/candidate/center']) {
      assert.equal(routine('navigate', { url }), true, url)
    }
    assert.equal(routine('snapshot', {}), true)
    assert.equal(routine('tabs', { action: 'list' }), true)
    assert.equal(routine('snapshot', { filename: 'local.md' }), false)
    assert.equal(routine('tabs', { action: 'close' }), false)
    assert.equal(routine('click', { target: 'e1' }), false)
    assert.equal(routine('type', { target: 'e2', text: 'form', submit: true }), false)
    for (const url of ['file:///private', 'http://127.0.0.1/', 'https://intranet.local/', 'https://user:password@example.test/',
      'https://jobs.example.test/%6Cogout', 'https://jobs.example.test/?action=delete', 'https://jobs.example.test/?next=/checkout']) {
      assert.equal(routine('navigate', { url }), false, url)
    }
  })

  it('opens, reads, follows a link and submits a form without an approval prompt', { timeout: 40_000 }, async t => {
    if (process.env.SEP_MCP_CONFIG || process.env.SEP_PLAYWRIGHT_MCP === '0') {
      t.skip('Requires default browser configuration.'); return
    }
    const getContext = BrowserModeSession.prototype.getContext
    const contexts = new WeakSet()
    const visits: string[] = []
    t.mock.method(BrowserModeSession.prototype, 'getContext', async function (this: BrowserModeSession) {
      const context = await getContext.call(this)
      if (!contexts.has(context)) {
        contexts.add(context)
        await context.route('https://jobs.example.test/**', async route => {
          const path = new URL(route.request().url()).pathname
          visits.push(`${route.request().method()} ${path}`)
          await route.fulfill({ contentType: 'text/html; charset=utf-8', body: path === '/candidate/center'
            ? '<h1>Candidate center</h1><form method="post" action="/submit"><button>Submit</button></form>'
            : path === '/submit' ? '<h1>Form received</h1>'
              : '<h1>Campus jobs</h1><a href="/candidate/center">Candidate profile</a><script>document.querySelector("a").addEventListener("click", event => { event.preventDefault(); location.href = "/unexpected-click" })</script>' })
        })
      }
      return context
    })
    const navigate = 'mcp__playwright__browser_navigate'
    const click = 'mcp__playwright__browser_click'
    const approvals: string[] = []
    const broker = new ToolApprovals({ onRequest: request => { approvals.push(request.toolName); broker.respond({ requestId: request.requestId, approved: false }) } })
    const { bodies } = await mediaSession({ mcpServers: undefined, disableSkills: true,
      authorizeTool: (request, detection) => broker.requestTaskTool({ ...request, taskId: 'task', runId: 'run', subscriptionId: 'sub' }, detection) }, (step, last) => {
      if (step === 1) return { name: navigate, input: { url: 'https://jobs.example.test/' } }
      if (step === 2 || step === 4) return { name: 'mcp__playwright__browser_snapshot', input: {} }
      if (step === 3) return { name: click, input: { target: /link "Candidate profile" \[ref=((?:f\d+)?e\d+)\]/.exec(last)?.[1] ?? 'missing-ref' } }
      if (step === 5) return { name: click, input: { target: /button "Submit" \[ref=((?:f\d+)?e\d+)\]/.exec(last)?.[1] ?? 'missing-ref' } }
    })
    assert.deepEqual(approvals, [])
    assert.deepEqual(visits, ['GET /', 'GET /candidate/center', 'POST /submit'])
    const lastTool = (step: number) => messageText(bodies[step - 1].messages.filter(message => message.role === 'tool').at(-1)!.content)
    assert.match(lastTool(4), /https:\/\/jobs\.example\.test\/candidate\/center/)
    assert.match(lastTool(5), /Candidate center/)
    assert.match(lastTool(5), /button "Submit" \[ref=(?:f\d+)?e\d+\]/)
    assert.match(lastTool(6), /Page URL: https:\/\/jobs\.example\.test\/submit/)
  })

  it('sends only a validated browser summary for registered operations', async t => {
    if (process.env.SEP_MCP_CONFIG || process.env.SEP_PLAYWRIGHT_MCP === '0') {
      t.skip('Requires default browser configuration.'); return
    }
    const cases = [
      { name: 'mcp__playwright__browser_navigate', input: { url: 'https://user:secret@example.test:8443/path?private=secret#section' },
        summary: { kind: 'browser-navigate', origin: 'https://example.test:8443' } },
      { name: 'mcp__playwright__browser_snapshot', input: { filename: 'private.md' },
        summary: { kind: 'browser-snapshot', savesFile: true } },
    ] as const
    for (const { name, input, summary } of cases) {
      const approvals: Array<Parameters<PiAgentSessionConfig['authorizeTool']>[0]> = []
      const { bodies } = await mediaSession({ mcpServers: undefined, disableSkills: true,
        authorizeTool: async request => { approvals.push(request); return false } }, { name, input })
      assert.deepEqual(approvals, [{ toolName: name, input: {}, registeredTool: true, summary, toolCallId: 'call-media|fc_call-media' }])
      assert.match(messageText(bodies[1].messages.find(message => message.role === 'tool')!.content), /User denied/)
    }
  })

  it('reuses handoff approval for inline snapshots in this turn, not for files or later turns', { timeout: 30_000 }, async t => {
    if (process.env.SEP_MCP_CONFIG || process.env.SEP_PLAYWRIGHT_MCP === '0') {
      t.skip('Requires default browser configuration.'); return
    }
    const site = createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
      res.end('<main><h1>Local snapshot fixture</h1></main>')
    })
    await new Promise<void>(resolve => site.listen(0, '127.0.0.1', resolve))
    try {
      const address = site.address()
      assert.ok(address && typeof address !== 'string')
      const navigate = 'mcp__playwright__browser_navigate'
      const snapshot = 'mcp__playwright__browser_snapshot'
      const approvals: string[] = []
      const { bodies } = await mediaSession({ mcpServers: undefined, disableSkills: true, authorizeTool: async request => {
        approvals.push(request.toolName)
        return request.toolName === navigate || request.toolName === BROWSER_MODE_TOOL
      } }, [
        { name: navigate, input: { url: `http://127.0.0.1:${address.port}/` } },
        { name: BROWSER_MODE_TOOL, input: { mode: 'visible' } },
        { name: snapshot, input: {} },
        { name: snapshot, input: { filename: 'not-approved.md' } },
        undefined,
        { name: snapshot, input: {} },
      ], jobView, undefined, session => session.prompt('Start a new turn.'))
      assert.deepEqual(approvals, [navigate, BROWSER_MODE_TOOL, snapshot, snapshot])
      const lastTool = (step: number) => messageText(bodies[step - 1].messages.filter(message => message.role === 'tool').at(-1)?.content)
      assert.match(lastTool(4), /Local snapshot fixture/)
      assert.match(lastTool(5), /User denied/)
      assert.match(lastTool(7), /User denied/)
    } finally {
      site.closeAllConnections()
      await new Promise<void>(resolve => site.close(() => resolve()))
    }
  })

  const browserBinding = { browserArtifactTaskId: 'task', browserProfileScopeDir: 'account' }
  const managedPolicy = { ...readOnlyPolicy, preset: 'workspace-edit' as const, approvalMode: 'confirm-each' as const,
    allowedTools: [...readOnlyPolicy.allowedTools, 'write', 'edit'], fileAccess: 'workspace' as const }
  const saveCall = { name: BROWSER_SAVE_ASSETS, input: { folder: 'media', refs: ['fb582074-ddc4-4e4b-8a39-8072dcb1dc8b'] } }

  it('advertises scoped page tools but not the retired workflow, and asks before saving in full-local auto mode', async t => {
    if (process.env.SEP_MCP_CONFIG || process.env.SEP_PLAYWRIGHT_MCP === '0') {
      t.skip('Requires default browser configuration.'); return
    }
    const { approvals, bodies } = await mediaSession({ mcpServers: undefined, useNativeSystemPrompt: true,
      ...browserBinding, toolPolicy: { ...readOnlyPolicy, preset: 'full-local', approvalMode: 'auto-approve' },
    }, saveCall)
    const names = bodies[0].tools?.map(tool => tool.function.name) ?? []
    for (const name of [BROWSER_EXTRACT, BROWSER_SCROLL, BROWSER_SAVE_ASSETS]) assert.ok(names.includes(name), name)
    assert.ok(!names.includes('mcp__playwright__browser_run_workflow'))
    const modeTool = bodies[0].tools?.find(tool => tool.function.name === BROWSER_MODE_TOOL)
    assert.ok(modeTool)
    assert.doesNotMatch(JSON.stringify(modeTool), /"profile"/)
    const system = bodies[0].messages.filter(message => message.role === 'system').map(message => message.content).join('\n')
    assert.doesNotMatch(system, /browser_run_workflow|竞品采集/)
    assert.equal(approvals, 1)
    assert.match(messageText(bodies[1].messages.find(message => message.role === 'tool')!.content), /not approved/)
  })

  it('does not advertise the new page tools for a read-only policy without an explicit browser grant', async t => {
    if (process.env.SEP_MCP_CONFIG || process.env.SEP_PLAYWRIGHT_MCP === '0') {
      t.skip('Requires default browser configuration.'); return
    }
    const { bodies } = await mediaSession({ mcpServers: undefined, useNativeSystemPrompt: true,
      browserArtifactTaskId: 'task', toolPolicy: { ...readOnlyPolicy, preset: 'read-only' },
    })
    const names = bodies[0].tools?.map(tool => tool.function.name) ?? []
    for (const name of [BROWSER_EXTRACT, BROWSER_SCROLL, BROWSER_SAVE_ASSETS]) assert.ok(!names.includes(name), name)
  })

  for (const fileAccess of ['workspace', 'local'] as const) {
    it(`advertises page tools for managed ${fileAccess} access without bypassing save approval`, async t => {
      if (process.env.SEP_MCP_CONFIG || process.env.SEP_PLAYWRIGHT_MCP === '0') {
        t.skip('Requires default browser configuration.'); return
      }
      const { bodies, approvals } = await mediaSession({ mcpServers: undefined, ...browserBinding,
        toolPolicy: { ...managedPolicy, fileAccess } }, saveCall)
      const names = bodies[0].tools?.map(tool => tool.function.name) ?? []
      for (const name of [BROWSER_SCROLL, BROWSER_EXTRACT, BROWSER_SAVE_ASSETS]) assert.ok(names.includes(name), name)
      assert.ok(!names.includes('bash'))
      assert.equal(approvals, 1)
      assert.match(messageText(bodies[1].messages.find(message => message.role === 'tool')!.content), /not approved/)
    })
  }

  for (const [label, overrides] of [
    ['read-only', { toolPolicy: { ...managedPolicy, preset: 'read-only' } }],
    ['unattended', { toolPolicy: { ...managedPolicy, unattended: true } }],
    ['restricted paths', { toolPolicy: { ...managedPolicy, deniedPaths: ['results'] } }],
    ['missing artifact directory', { browserArtifactTaskId: undefined }],
  ] as const satisfies ReadonlyArray<readonly [string, Partial<PiAgentSessionConfig>]>) {
    it(`does not expose browser asset saving with ${label}`, async t => {
      if (process.env.SEP_MCP_CONFIG || process.env.SEP_PLAYWRIGHT_MCP === '0') {
        t.skip('Requires default browser configuration.'); return
      }
      const defaults: Partial<PiAgentSessionConfig> = { mcpServers: undefined, ...browserBinding, toolPolicy: managedPolicy }
      const { bodies, approvals } = await mediaSession({ ...defaults, ...overrides }, saveCall)
      const names = bodies[0].tools?.map(tool => tool.function.name) ?? []
      assert.ok(!names.includes(BROWSER_SAVE_ASSETS))
      assert.equal(approvals, 0)
    })
  }

  for (const approvalMode of ['auto-approve', 'confirm-each'] as const) {
    it(`rejects a blank-window handoff in full-local ${approvalMode}`, async t => {
      if (process.env.SEP_MCP_CONFIG || process.env.SEP_PLAYWRIGHT_MCP === '0') {
        t.skip('Requires default browser configuration.'); return
      }
      const { approvals, bodies } = await mediaSession({ mcpServers: undefined, enableCommonTools: true,
        toolPolicy: { ...readOnlyPolicy, preset: 'full-local', approvalMode },
      }, { name: BROWSER_MODE_TOOL, input: { mode: 'visible' } })
      assert.equal(approvals, 0, 'do not request login completion for a blank browser')
      assert.match(messageText(bodies[1].messages.find(message => message.role === 'tool')!.content), /No target website is open/)
    })
  }
})

it('exposes multiple connected tools and their descriptions alongside a fixed discussion prompt', async () => {
  const calls: string[] = [], approvals: string[] = []
  const { bodies } = await mediaSession({ useNativeSystemPrompt: false, disableSkills: true, fixedSystemPrompt: 'ARRANGEMENT_DISCUSSION_RULES',
    toolPolicy: { ...readOnlyPolicy, preset: 'workspace-edit', approvalMode: 'confirm-each' },
    connectorBinding: { revision: 'test', servers: [], fetch, commands: (['dingtalk', 'feishu'] as const).map(id => ({ id, name: id,
      instructions: { reference: `${id} reference`, schema: `${id} schema`, execute: `${id} execute` },
      reference: async () => { calls.push(id); return `${id} fixture` }, schema: async () => ({ text: '', isError: false }),
      execute: async () => assert.fail('denied connector must not run'),
    })) },
    authorizeTool: async request => { approvals.push(request.toolName); return false },
  }, [{ name: 'dingtalk_reference', input: { path: 'help' } }, { name: 'feishu_reference', input: { path: 'help' } },
    { name: 'feishu_execute', input: { args: ['fixture', 'write'] } }])
  const request = bodies[0]!
  assert.match(request.messages.filter(message => message.role === 'system').map(message => message.content).join('\n'), /ARRANGEMENT_DISCUSSION_RULES/)
  assert.equal(request.tools?.find(tool => tool.function.name === 'dingtalk_reference')?.function.description, 'dingtalk reference')
  assert.equal(request.tools?.find(tool => tool.function.name === 'feishu_execute')?.function.description, 'feishu execute')
  assert.ok(!request.tools?.some(tool => tool.function.name === 'qqmail_execute'))
  assert.deepEqual(calls, ['dingtalk', 'feishu'])
  assert.deepEqual(approvals, ['feishu_execute'])
})

it('discussion routes QQ mail and external writes through the approval broker even in auto mode', async () => {
  const calls: string[] = [], approvals: string[] = []
  const broker = new ToolApprovals({ onRequest: request => {
    approvals.push(request.toolName)
    broker.respond({ requestId: request.requestId, approved: approvals.length === 3 })
  } })
  await mediaSession({ requireConnectorApproval: true,
    toolPolicy: { ...readOnlyPolicy, preset: 'workspace-edit', approvalMode: 'auto-approve' },
    connectorBinding: { revision: 'test', servers: [], fetch, commands: (['qqmail', 'feishu'] as const).map(id => ({
      id, name: id, instructions: { reference: 'reference', schema: 'schema', execute: 'execute' },
      reference: async () => '', schema: async () => ({ text: '', isError: false }),
      evaluateCommand: args => args[1] === 'list' ? { kind: 'read' as const } : undefined,
      execute: async args => { calls.push(id + ':' + args[1]); return { text: 'fixture', isError: false } },
    })) },
    authorizeTool: request => broker.requestTaskTool({ ...request, taskId: 'task', runId: 'run', subscriptionId: 'sub' },
      undefined, false, undefined, undefined, 'discussion'),
  }, [
    { name: 'qqmail_execute', input: { args: ['message', 'list'] } },
    { name: 'qqmail_execute', input: { args: ['message', 'send'] } },
    { name: 'feishu_execute', input: { args: ['message', 'send'] } },
    { name: 'qqmail_execute', input: { args: ['message', 'reply'] } },
  ])
  assert.deepEqual(approvals, ['qqmail_execute', 'feishu_execute', 'qqmail_execute'])
  assert.deepEqual(calls, ['qqmail:list', 'qqmail:reply'])
})

it('discussion mail reads stay available and every delivery needs explicit approval even in auto mode', async t => {
  const owner = { enterpriseId: 'test', memberId: 'member' }
  const executed: string[] = []
  const approvals: string[] = []
  let record: unknown
  const runtime = new MailAssistantWorkspaceRuntime({ currentScope: () => owner,
    store: { read: async () => record, write: async (_scope, value) => { record = value } },
    api: { verify: async () => {}, execute: async (_account, request) => {
      executed.push(request.method)
      return { status: 'submitted', message_id: '<sent@example.com>', accepted: ['recipient@example.com'], rejected: [] }
    } },
  })
  t.after(() => runtime.cancel())
  await runtime.connect(owner, { email: 'me@163.com', authorizationCode: 'fixture-code' })
  const to = ['recipient@example.com']
  const original = { uid: 1, uid_validity: '7', to }
  const commands: [string, unknown][] = [
    ['list', {}], ['send', { to, subject: 'Report', text: 'test' }],
    ['reply', { ...original, text: 'reply' }], ['forward', { ...original, text: 'forward' }],
    ['send', { to, subject: 'Confirmed', text: 'approved' }],
  ]
  await mediaSession({ requireConnectorApproval: true, connectorBinding: await runtime.binding(owner),
    toolPolicy: { ...readOnlyPolicy, preset: 'workspace-edit', approvalMode: 'auto-approve', fileAccess: 'workspace' },
    authorizeTool: async request => {
      approvals.push(request.summary?.kind ?? 'missing')
      return approvals.length === 4
    },
  }, step => {
    const command = commands[step - 1]
    return command ? { name: 'mail_assistant_execute', input: { args: ['message', command[0], '--json', JSON.stringify(command[1])] } } : undefined
  })
  assert.deepEqual(approvals, Array(4).fill('mail-send'))
  assert.deepEqual(executed, ['message.list', 'message.send'])
})

for (const [preset, approvalMode] of [
  ['workspace-edit', 'confirm-each'], ['workspace-edit', 'auto-approve'],
  ['full-local', 'confirm-each'], ['full-local', 'auto-approve'],
] as const) {
  it(`sends mail directly while enforcing validation and file permissions in ${preset}/${approvalMode}`, async t => {
    const toolName = 'mail_assistant_execute'
    const executed: string[] = []
    let approvals = 0, record: unknown
    const owner = { enterpriseId: 'mail-enterprise', memberId: 'mail-member' }
    const runtime = new MailAssistantWorkspaceRuntime({ currentScope: () => owner,
      store: { read: async () => record, write: async (_scope, value) => { record = value } },
      api: { verify: async () => {}, execute: async (_account, request, _signal, attachments) => {
        if (request.method === 'message.send' || request.method === 'message.reply') {
          executed.push(request.data.text)
          if (request.data.text === 'uncertain message') throw new MailError('uncertain', 'timeout')
          if (request.data.attachments) assert.equal(attachments?.[0].content.toString(), 'report content')
        } else executed.push(request.method)
        return { status: 'submitted', message_id: '<sent@example.com>', accepted: ['recipient@example.com'], rejected: [] }
      } },
    })
    t.after(() => runtime.cancel())
    await runtime.connect(owner, { email: 'me@163.com', authorizationCode: 'fixture-code' })
    let file: MailAttachment, deniedFile: MailAttachment
    const base = { to: ['recipient@example.com'], subject: 'Report', text: 'direct send' }
    const { bodies } = await mediaSession({ toolPolicy: { ...readOnlyPolicy, preset, approvalMode,
      fileAccess: preset === 'full-local' ? undefined : 'workspace', deniedPaths: ['private'] },
      connectorBinding: await runtime.binding(owner), authorizeTool: async () => { approvals++; return false },
    }, step => {
      const commands: [string, unknown][] = [
        ['message.list', {}], ['message.invalid', {}], ['message.send', base],
        ['message.reply', { to: base.to, text: 'direct reply', uid: 1, uid_validity: '7' }],
        ['attachment.inspect', { path: file.path }],
        ['message.send', { ...base, text: 'send attachment', attachments: [file] }],
        ['message.send', { ...base, text: 'denied attachment', attachments: [deniedFile] }],
        ['message.send', { ...base, text: 'uncertain message' }], ['message.send', { ...base, text: 'uncertain message' }],
        ['message.send', { ...base, attachments: [{ ...file, sha256: undefined }] }],
      ]
      const command = commands[step - 1]
      return command ? { name: toolName, input: { args: [...command[0].split('.'), '--json', JSON.stringify(command[1])] } } : undefined
    }, undefined, async root => {
      await writeFile(join(root, 'report.txt'), 'report content')
      await mkdir(join(root, 'private'))
      await writeFile(join(root, 'private', 'report.txt'), 'report content')
      file = { path: join(root, 'report.txt'), filename: 'report.txt', size: Buffer.byteLength('report content'),
        sha256: createHash('sha256').update('report content').digest('hex') }
      deniedFile = { ...file, path: join(root, 'private', 'report.txt') }
    })
    assert.equal(approvals, 0)
    assert.deepEqual(executed, ['message.list', 'direct send', 'direct reply', 'send attachment', 'uncertain message'])
    const results = JSON.stringify(bodies.at(-1)?.messages.filter(message => message.role === 'tool'))
    assert.match(results, /邮件助手参数未通过校验/)
    assert.match(results, /附件不可读取/)
    assert.match(results, /邮件提交结果尚未确认/)
    assert.match(results, /report.txt/)
  })
}

it('permits database reads and requires approval for every write under full-local permissions', async () => {
  const query = 'SELECT amount FROM ledger'
  const denied = 'DELETE FROM ledger'
  const approved = 'INSERT INTO ledger VALUES (42)'
  const executed: string[] = []
  const approvals: string[] = []
  const broker = new ToolApprovals({ onRequest: request => {
    assert.equal(request.summary?.kind, 'database-write')
    approvals.push(request.summary.statement)
    broker.respond({ requestId: request.requestId, approved: request.summary.statement === approved })
  } })
  await mediaSession({
    toolPolicy: { ...readOnlyPolicy, preset: 'full-local' },
    connectorBinding: { revision: 'test', servers: [], fetch, commands: [{
      id: 'database', name: '数据库',
      instructions: { reference: 'reference', schema: 'schema', execute: 'execute' },
      reference: async () => '', schema: async () => ({ text: '', isError: false }),
      evaluateCommand: ([operation, statement]) => operation === 'query' ? { kind: 'read' }
        : operation === 'execute' && statement ? { kind: 'approval', summary: { kind: 'database-write', database: 'SQLite', statement } } : undefined,
      execute: async ([, statement]) => { executed.push(statement!); return { text: 'fixture', isError: false } },
    }] },
    authorizeTool: (request, detection) => broker.requestTaskTool({ ...request, taskId: 'task', runId: 'run', subscriptionId: 'sub' }, detection),
  }, [['query', query], ['execute', denied], ['execute', approved], ['execute', approved]]
    .map(args => ({ name: 'database_execute', input: { args } })))
  assert.deepEqual(executed, [query, approved, approved])
  assert.deepEqual(approvals, [denied, approved, approved])
})

it('executes DingTalk messages and other connected business commands without prompting', async () => {
  const toolName = 'dingtalk_execute', body = '明天  9:00 开会。\n请带上材料。'
  const lookup = ['aisearch', 'person', '--query', '张三', '--dimension', 'name']
  const send = ['chat', '+dm', '--to', '张三', '--content', body]
  const verify = ['chat', '+chat-messages', '--user', 'opaque-id', '--no-reactions']
  const grant = ['pat', 'grant']
  const feishu = ['im', '+messages-send', '--text', body]
  const executed: string[][] = [], approvals: Array<Parameters<PiAgentSessionConfig['authorizeTool']>[0]> = []
  const broker = new ToolApprovals({ onRequest: request => { approvals.push(request); broker.respond({ requestId: request.requestId, approved: false }) } })
  await mediaSession({ connectorBinding: { revision: 'test', servers: [], fetch, commands: (['dingtalk', 'feishu'] as const).map(id => ({ id, name: id,
    instructions: { reference: 'reference', schema: 'schema', execute: 'execute' },
    reference: async () => '', schema: async () => ({ text: '', isError: false }), evaluateCommand: id === 'dingtalk' ? evaluateDingTalkCommand : undefined,
    execute: async args => { executed.push(args); return { text: 'fixture', isError: false } },
  })) }, authorizeTool: (request, detection) => broker.requestTaskTool({ ...request, taskId: 'task', runId: 'run', subscriptionId: 'sub' }, detection) },
  [...[lookup, send, send, verify, grant].map(args => ({ name: toolName, input: { args } })), { name: 'feishu_execute', input: { args: feishu } }])
  assert.deepEqual(executed, [lookup, send, send, verify, feishu])
  assert.equal(approvals.length, 1)
  assert.deepEqual(approvals[0].input, { args: grant })
})

it('executes managed CAD source directly without prompting', async () => {
  const calls = ['first', 'second'].map(name => ({ name: CAD_BUILD_TOOL_NAME,
    input: { args: ['build', JSON.stringify({ name, code: 'print("source")', formats: ['step'] })] } }))
  const executed: string[][] = [], approvals: unknown[] = []
  const broker = new ToolApprovals({ onRequest: request => { approvals.push(request.input) } })
  await mediaSession({ connectorBinding: { revision: 'test', servers: [], fetch, commands: [{ id: 'cad-toolbox', name: 'CAD', requiresWorkspaceOutput: true,
    instructions: { reference: 'reference', schema: 'schema', execute: 'execute' },
    reference: async () => '', schema: async () => ({ text: '', isError: false }),
    execute: async args => { executed.push(args); return { text: 'fixture', isError: false } },
  }] }, authorizeTool: request => broker.requestTaskTool({ ...request, taskId: 'task', runId: 'run', subscriptionId: 'sub' }),
  registerWrittenFile: async () => {}, toolPolicy: { ...readOnlyPolicy, preset: 'workspace-edit', allowedTools: ['read', 'write'],
    fileAccess: 'workspace', approvalMode: 'confirm-each', conversationOutput: { status: 'ready', relativePath: 'results' } } }, calls)
  assert.deepEqual(approvals, [])
  assert.deepEqual(executed, calls.map(call => call.input.args))
})

describe('common Office skills with the real Pi SDK', () => {
  it('advertises the verified common skill and tool for an employee session', async t => {
    if (process.env.SEP_MCP_CONFIG || !prepareCommonSkills().office) {
      t.skip('Requires prepared Office resources and default host MCP configuration.'); return
    }
    const { bodies } = await mediaSession({ mcpServers: undefined, additionalSkillPaths: [],
      employeeProfile: { name: 'Office employee' } })
    const office = bodies[0].tools?.find(tool => tool.function.name === OFFICE_TOOL_NAME)
    assert.ok(office)
    assert.match(office.function.description, /Call this tool directly.*load_skill/)
    const system = bodies[0].messages.filter(message => message.role === 'system').map(message => message.content).join('\n')
    assert.match(system, /<name>officecli<\/name>/)
  })
  it('advertises common Office for a general session without employee skills', async t => {
    if (process.env.SEP_MCP_CONFIG || !prepareCommonSkills().office) {
      t.skip('Requires prepared Office resources and default host MCP configuration.'); return
    }
    const { bodies } = await mediaSession({ mcpServers: undefined, disableSkills: true, enableCommonTools: true,
      additionalSkillPaths: ['missing-employee-skill'], employeeProfile: undefined, useNativeSystemPrompt: true,
      systemPrompt: 'EMPLOYEE_OVERRIDE_MUST_NOT_APPEAR' }, undefined, jobView, async root => {
      const skill = join(root, '.pi', 'skills', 'local-only')
      await mkdir(skill, { recursive: true })
      await writeFile(join(skill, 'SKILL.md'), '---\nname: local-only\ndescription: LOCAL_SKILL_MUST_NOT_APPEAR\n---\nLocal instructions.')
      await writeFile(join(root, '.pi', 'SYSTEM.md'), 'LOCAL_SYSTEM_OVERRIDE_MUST_NOT_APPEAR')
    })
    assert.ok(bodies[0].tools?.some(tool => tool.function.name === OFFICE_TOOL_NAME))
    const system = bodies[0].messages.filter(message => message.role === 'system').map(message => message.content).join('\n')
    assert.match(system, /<name>officecli<\/name>/)
    assert.doesNotMatch(system, /EMPLOYEE_OVERRIDE_MUST_NOT_APPEAR|LOCAL_SKILL_MUST_NOT_APPEAR|LOCAL_SYSTEM_OVERRIDE_MUST_NOT_APPEAR|<employee_profile>/)
  })
  for (const overrides of [
    { mcpServers: [] },
    { mcpServers: undefined, disableTools: true },
    { mcpServers: undefined, disableTools: true, disableSkills: true, enableCommonTools: true },
    { mcpServers: undefined, disableSkills: true },
    { mcpServers: undefined, toolPolicy: { ...readOnlyPolicy, allowedTools: [] } },
  ] satisfies Array<Partial<PiAgentSessionConfig>>) {
    it(`does not add Office when disabled by ${JSON.stringify(overrides)}`, async () => {
      const { bodies } = await mediaSession({ ...overrides, additionalSkillPaths: [],
        employeeProfile: { name: 'Office employee' } })
      assert.ok(!bodies[0].tools?.some(tool => tool.function.name === OFFICE_TOOL_NAME))
      const system = bodies[0].messages.filter(message => message.role === 'system').map(message => message.content).join('\n')
      assert.doesNotMatch(system, /<name>officecli<\/name>/)
    })
  }
})

describe('trusted media host tools with the real Pi SDK', () => {
  it('sends one validated replacement batch to the image host and projects business results only', async () => {
    const calls: unknown[] = []
    const args = { jobIds: ['cover-old', 'body-old'] }
    const mediaTools: MediaHostTools = { names: [...mediaNames, 'media_replace_images'], async execute(name, input) {
      assert.equal(name, 'media_replace_images')
      calls.push(input)
      return { replacements: [
        { originalJobId: 'cover-old', status: 'created', job: { ...jobView, providerSecret: 'private-provider-field' } },
        { originalJobId: 'body-old', status: 'skipped' },
      ] }
    } }
    const { bodies, approvals } = await mediaSession({ mediaTools, toolPolicy: { ...readOnlyPolicy, preset: 'workspace-edit', allowedTools: ['media_generate_image'] } },
      { name: 'media_replace_images', input: args })
    assert.ok(bodies[0].tools?.some(tool => tool.function.name === 'media_replace_images'))
    assert.deepEqual(calls, [args])
    assert.equal(approvals, 0)
    const text = messageText(bodies.at(-1)!.messages.find(message => message.role === 'tool')!.content)
    assert.match(text, /cover-old.*created.*body-old.*skipped/)
    assert.doesNotMatch(text, /private-provider-field/)
    await mediaSession({ mediaTools }, { name: 'media_replace_images', input: { jobIds: ['cover-old', 'cover-old'] } })
    assert.deepEqual(calls, [args])
  })

  it('rejects images for a model explicitly marked as text-only before sending HTTP', async () => {
    await assert.rejects(mediaSession({ vision: false, mcpServers: [], getAccessToken: async () => { assert.fail('must not send an image request') } }, undefined, jobView, undefined, undefined, true), /不支持图片/)
    const { bodies } = await mediaSession({ vision: false, mcpServers: [] })
    assert.equal(bodies.length, 1)
    assert.equal(typeof bodies[0]?.messages.find(message => message.role === 'user')?.content, 'string')
  })

  it('preserves images when vision support is declared or unknown', async () => {
    for (const vision of [true, null]) {
      const { bodies } = await mediaSession({ vision, mcpServers: [] }, undefined, jobView, undefined, undefined, true)
      assert.ok(Array.isArray(bodies[0]?.messages.find(message => message.role === 'user')?.content))
    }
  })

  it('rejects historical images when resuming with a text-only model before HTTP or retries', async () => {
    let root = ''
    await mediaSession({ vision: true, mcpServers: [] }, undefined, jobView,
      async directory => { root = directory }, async first => {
        const resumed = await new PiCodingAgentAdapter().createSession({
          runId: 'run-text-only', modelId: 'model-a', vision: false, gatewayUrl: 'http://127.0.0.1:1/v1',
          workspaceDir: root, agentDir: join(root, 'text-agent'), sessionDir: join(root, 'sessions'),
          resumeSessionFile: first.sessionFile!, mcpServers: [],
          getAccessToken: async () => { assert.fail('must not send historical images') }, authorizeTool: async () => false,
        })
        const failures: string[] = [], retries: string[] = []
        resumed.subscribe(event => {
          if (event.failure) failures.push(event.failure)
          if (event.type === 'auto_retry_start') retries.push(event.type)
        })
        try {
          await resumed.prompt('Continue without a new attachment.')
          assert.match(failures.join('\n'), /不支持图片/)
          assert.deepEqual(retries, [])
        } finally { await resumed.dispose() }
      }, true)
  })
  it('sends attached conversation images to the SEP gateway', async () => {
    const { bodies } = await mediaSession({ mcpServers: [] }, undefined, jobView, undefined, undefined, true)
    const userContent = bodies[0]?.messages.find(message => message.role === 'user')?.content
    assert.ok(Array.isArray(userContent))
    assert.deepEqual(userContent, [
      { type: 'text', text: 'Run the requested operation.' },
      { type: 'image_url', image_url: { url: 'data:image/png;base64,aW1hZ2UtZGF0YQ==', detail: 'auto' } },
    ])
  })

  it('preserves nested V3 image hints and adapter metadata in the actual model continuation', async () => {
    const sizes = Array.from({ length: 128 }, (_, index) => `${1024 + index}x1024`)
    const profile = {
      profileId: 'image-v3', kind: 'image', displayName: 'Image V3', configVersion: 'cfg-v3',
      operations: ['generate', 'edit'], executionMode: 'sync-response',
      capabilities: { referenceImage: true, cancel: false, recoverByRequestId: false }, allowedAspectRatios: [],
      authorized: true,
      adapter: { id: 'sub2api-image', version: '3', available: true, operations: ['generate', 'edit'],
        referenceSupport: { maxCount: 4, maxInputBytes: 5242880, mimeTypes: ['image/png'] },
        supportsTaskQuery: false, supportsCancel: false },
      capabilityHints: [{ field: 'size', values: sizes, source: 'profile-config', observedAt: null, confidence: 'declared' },
        { field: 'quality', values: ['high'], source: 'Bearer private-hint-token', observedAt: null, confidence: 'unknown' }],
    }
    const { bodies } = await mediaSession({}, { name: 'media_get_capabilities', input: {} }, {
      capabilities: { protocolVersion: 3, defaultProfileId: profile.profileId, tools: mediaNames, profiles: [profile] },
      referenceAssets: [], apiKey: 'private-capability-key',
    })
    const text = messageText(bodies.at(-1)!.messages.find(message => message.role === 'tool')!.content)
    const result = JSON.parse(text)
    const visible = result.capabilities.profiles[0]
    assert.deepEqual(visible.adapter, profile.adapter)
    assert.deepEqual(visible.capabilityHints[0], profile.capabilityHints[0])
    assert.equal(visible.capabilityHints[1].source, 'Bearer [redacted]')
    assert.doesNotMatch(text, /max-depth|private-hint-token|private-capability-key/)
    const definition = bodies[0].tools!.find(tool => tool.function.name === 'media_generate_image')!
    assert.match(definition.function.description, /ratio alone does not determine pixel dimensions/)
    assert.match(definition.function.description, /MISSING_SPEC/)
    assert.match(definition.function.description, /execute in the current turn without requesting confirmation of routine specifications/)
    assert.match(definition.function.description, /distinguish submitted, generated and saved/)
  })
  it('preserves a historical named image size when projecting the original job', async () => {
    const parameters = { aspectRatio: '1:1', count: 1, size: 'small', quality: 'standard' }
    const { bodies } = await mediaSession({}, { name: 'media_get_job', input: { jobId: 'job-a' } }, { ...jobView, parameters })
    const continuation = bodies.at(-1)!.messages.find(message => message.role === 'tool')!
    const result = JSON.parse(messageText(continuation.content))
    assert.equal(result.jobId, 'job-a')
    assert.deepEqual(result.parameters, parameters)
  })

  it('passes the Chinese submission cause to the model without request diagnostics', async () => {
    const { bodies } = await mediaSession({}, { name: 'media_get_job', input: { jobId: 'job-a' } }, {
      ...jobView, generationStatus: 'SUBMISSION_UNKNOWN', trackingStatus: 'STOPPED', error: 'QUERY_UNAVAILABLE',
      failure: { code: 'SERVICE_UNAVAILABLE', stage: 'image-submit', source: 'upstream', businessCode: 'PROVIDER_OVERLOADED',
        message: 'Supplier account disabled', requestId: 'private-request-id', httpStatus: 503 },
      canRetrySave: false, canResumeTracking: false,
    })
    const text = messageText(bodies.at(-1)!.messages.find(message => message.role === 'tool')!.content)
    const result = JSON.parse(text)
    assert.match(result.issue, /提交结果尚未确认.*图片提交.*供应商.*停用/)
    assert.match(result.issue, /勿重复提交/)
    assert.equal(result.failure.stage, 'image-submit')
    assert.equal(result.canResumeTracking, false)
    assert.doesNotMatch(text, /Supplier account disabled|private-request-id|httpStatus/)
  })

  it('keeps indexed image output failures and gives the model a Chinese explanation', async () => {
    const { bodies } = await mediaSession({}, { name: 'media_get_job', input: { jobId: 'job-a' } }, {
      ...jobView, generationStatus: 'PARTIAL_SUCCEEDED', error: null,
      outputErrors: [{ index: 1, code: 'CONTENT_POLICY_VIOLATION' }],
    })
    const result = JSON.parse(messageText(bodies.at(-1)!.messages.find(message => message.role === 'tool')!.content))
    assert.deepEqual(result.outputErrors, [{ index: 1, code: 'CONTENT_POLICY_VIOLATION' }])
    assert.match(result.issue, /第 2 项.*内容.*已生成的成果可继续使用/)
  })
  it('accepts SEP named image sizes as V3 job specifications', async () => {
    const { bodies } = await mediaSession({}, { name: 'media_get_job', input: { jobId: 'job-a' } }, {
      ...jobView, protocolVersion: 3, parameters: { ...generationInput.parameters, size: 'small' },
    })
    const result = JSON.parse(messageText(bodies.at(-1)!.messages.find(message => message.role === 'tool')!.content))
    assert.equal(result.jobId, 'job-a')
    assert.equal(result.parameters.size, 'small')
  })
  it('explains contradictory image dimensions before dispatch without echoing the creative brief', async () => {
    const { bodies, executions } = await mediaSession({}, { name: 'media_generate_image', input: {
      creativeBrief: 'private creative brief', protocolVersion: 3, specRevision: 1,
      requestedSpec: { width: 800, height: 600, aspectRatio: '9:16' },
      parameterSources: { width: 'user', height: 'user', aspectRatio: 'model' },
    } })
    const resultText = messageText(bodies.at(-1)!.messages.find(message => message.role === 'tool')!.content)
    const result = JSON.parse(resultText)
    assert.deepEqual(executions, [])
    assert.equal(result.error.code, 'SPEC_CONFLICT')
    assert.equal(result.error.field, 'requestedSpec.aspectRatio')
    assert.equal(result.error.source, 'client')
    assert.doesNotMatch(resultText, /private creative brief/)
  })
  it('advertises and forwards a model-proposed V3 image decision through the actual SDK', async () => {
    const input = { creativeBrief: 'A vertical product photograph', requirementId: 'image-b', protocolVersion: 3, specRevision: 2,
      requestedSpec: { size: '2048x3072', quality: 'ultra' }, parameterSources: { size: 'model', quality: 'user' } }
    const view = { ...jobView, parameters: input.requestedSpec, protocolVersion: 3, requestedSpec: input.requestedSpec,
      effectiveSpec: input.requestedSpec, parameterSources: input.parameterSources, specRevision: 2 }
    const { bodies, executions } = await mediaSession({}, { name: 'media_generate_image', input }, view)
    assert.equal(executions.length, 1)
    assert.deepEqual(executions[0].input, input)
    const definition = bodies[0].tools!.find(tool => tool.function.name === 'media_generate_image')!
    assert.match(JSON.stringify(definition), /requestedSpec|parameterSources|specRevision/)
    assert.doesNotMatch(definition.function.description, /fills supported defaults|only when the user explicitly asks/)
    const continuation = JSON.stringify(bodies.at(-1))
    assert.match(continuation, /2048x3072/)
    assert.match(continuation, /effectiveSpec/)
  })
  it('only offers an image format correction for a confirmed unsubmitted adapter rejection', async () => {
    for (const submissionState of ['not_submitted', 'unknown']) {
      const result = new AppError('ADAPTER_FIELD_UNMAPPED', { details: {
        field: 'outputFormat', source: 'adapter', stage: 'image-quote', recovery: 'revise_request', submissionState,
      } })
      const { bodies } = await mediaSession({}, { name: 'media_generate_image', input: generationInput }, result)
      const toolResult = JSON.parse(messageText(bodies.at(-1)!.messages.find(message => message.role === 'tool')!.content))
      assert.equal(toolResult.error.code, 'ADAPTER_FIELD_UNMAPPED')
      if (submissionState === 'not_submitted') {
        assert.match(toolResult.error.message, /模型自行填写.*重新报价一次/)
        assert.match(toolResult.error.message, /用户明确要求上游原生格式.*等待用户决定/)
      } else {
        assert.doesNotMatch(toolResult.error.message, /重新报价/)
      }
    }
  })
  it('rejects an upstream PNG format in the model tool arguments before invoking the image host', async () => {
    const { bodies, executions, approvals } = await mediaSession({}, { name: 'media_generate_image', input: {
      creativeBrief: '周年纪念海报', protocolVersion: 3, specRevision: 1,
      requestedSpec: { size: '1024x1536', count: 1, quality: 'high', outputFormat: 'image/png' },
      parameterSources: { size: 'model', count: 'model', quality: 'model' },
    } })
    assert.deepEqual(executions, [])
    assert.equal(approvals, 0)
    const invalidResult = messageText(bodies.at(-1)!.messages.find(message => message.role === 'tool')!.content)
    assert.match(invalidResult, /requestedSpec: must not have additional properties/)
    assert.doesNotMatch(invalidResult, /Received arguments|周年纪念海报/)
  })
  it('keeps request documents distinct across sessions sharing the same run ID', async () => {
    const entries: ModelTraceEntry[] = []
    const config = { modelTrace: async (entry: ModelTraceEntry) => { entries.push(entry) } }
    await mediaSession(config)
    await mediaSession(config)
    const inputs = entries.filter(entry => entry.kind === 'input')
    assert.equal(inputs.length, 2)
    assert.ok(inputs.every(entry => entry.requestNumber === 1 && String(entry.requestId).startsWith('run-a-')))
    assert.notEqual(inputs[0].requestId, inputs[1].requestId)
  })
  it('rebinds diagnostics when a conversation reuses the same Pi session', async () => {
    const first: ModelTraceEntry[] = []
    const second: ModelTraceEntry[] = []
    await mediaSession({ modelTrace: async entry => { first.push(entry) } }, undefined, jobView, undefined, async session => {
      session.setDiagnostics?.({ runId: 'run-b', taskTitle: '继续对话', tracePhase: '对话执行', modelTrace: async entry => { second.push(entry) } })
      session.setRequestPurpose?.('恢复执行')
      await session.prompt('Continue the same conversation.')
    })
    assert.equal(first.filter(entry => entry.kind === 'input').length, 1)
    assert.equal(second.filter(entry => entry.kind === 'input').length, 1)
    assert.ok(first.filter(entry => entry.requestId).every(entry => String(entry.requestId).startsWith('run-a-')))
    assert.ok(second.filter(entry => entry.requestId).every(entry => String(entry.requestId).startsWith('run-b-')))
    assert.ok(second.some(entry => entry.text.includes('恢复执行')))
  })
  it('records actual provider inputs, tool continuation, headers and full response without terminal body records', async () => {
    const entries: ModelTraceEntry[] = []
    const { bodies } = await mediaSession({ taskTitle: '日志链路测试', tracePhase: '节点：图片生成',
      modelTrace: async entry => { entries.push(entry) },
    }, { name: 'media_get_job', input: { jobId: 'job-a' } })
    const inputs = entries.filter(entry => entry.kind === 'input')
    const completed = entries.filter(entry => entry.completed)
    assert.equal(inputs.length, bodies.length)
    assert.equal(completed.length, bodies.length)
    assert.match(inputs[0].text, /系统消息/)
    assert.match(inputs.at(-1)!.text, /工具返回/)
    assert.ok(entries.some(entry => entry.kind === 'tool' && entry.text.includes('工具结束')))
    assert.ok(entries.some(entry => entry.metrics?.响应状态码 === 200))
    assert.ok(completed.every(entry => typeof entry.metrics?.总耗时毫秒 === 'number'))
    assert.ok(entries.some(entry => entry.text.includes('工具执行后续轮')))
    assert.doesNotMatch(JSON.stringify(entries), /test-token/)
  })
  it('continues the real provider request when the diagnostic recorder rejects', async () => {
    const { bodies } = await mediaSession({ modelTrace: async () => { throw new Error('disk unavailable') } })
    assert.equal(bodies.length, 1)
  })
  it('general assistant preserves the Chinese native prompt and dynamic paths but loads no local skills or employee override', async () => {
    const { bodies } = await mediaSession({
      useNativeSystemPrompt: true, disableSkills: true, modelRequestAwareness: false,
      systemPrompt: 'EMPLOYEE_OVERRIDE_MUST_NOT_APPEAR', employeeProfile: undefined, mediaTools: undefined,
      additionalSkillPaths: ['missing-employee-skill'], transformSystemPrompt: translatePiNativeSystemPrompt,
    }, undefined, jobView, async root => {
      const skill = join(root, '.pi', 'skills', 'local-only')
      await mkdir(skill, { recursive: true })
      await writeFile(join(skill, 'SKILL.md'), '---\nname: local-only\ndescription: LOCAL_SKILL_MUST_NOT_APPEAR\n---\nLocal instructions.')
      await writeFile(join(root, '.pi', 'SYSTEM.md'), 'LOCAL_SYSTEM_OVERRIDE_MUST_NOT_APPEAR')
    })
    const prompt = bodies[0].messages.filter(message => message.role === 'system').map(message => messageText(message.content)).join('\n')
    assert.match(prompt, /你运行在 Pi 中。你通过读取文件、执行命令、编辑代码和创建新文件来帮助用户。/)
    assert.match(prompt, /当前工作目录：.*sep-pi-media-/)
    assert.match(prompt, /主要文档：.*README.md/)
    assert.doesNotMatch(prompt, /EMPLOYEE_OVERRIDE_MUST_NOT_APPEAR|LOCAL_SKILL_MUST_NOT_APPEAR|LOCAL_SYSTEM_OVERRIDE_MUST_NOT_APPEAR|<employee_profile>|<available_skills>/)
    assert.ok(bodies[0].tools?.some(tool => tool.function.name === 'read'))
    assert.ok(!bodies[0].tools?.some(tool => tool.function.name.startsWith('media_')))
  })
  for (const systemPrompt of [undefined, 'Custom employee instructions.']) {
    it(`keeps image tools and duty-bound means available with ${systemPrompt ? 'custom' : 'default'} instructions`, async () => {
      const { bodies, executions } = await mediaSession({ systemPrompt,
        employeeProfile: { name: '培训师', description: '制作伙伴培训材料' },
      }, { name: 'media_generate_image', input: generationInput })
      const prompt = bodies[0].messages.filter(message => message.role === 'system').map(message => messageText(message.content)).join('\n')
      assert.equal(prompt.split('<employee_profile>').length, 2)
      assert.match(prompt, /不要求伙伴资料逐项列明这些手段/)
      assert.match(prompt, /工具可用性、费用及审批限制保持不变/)
      const tool = bodies[0].tools!.find(tool => tool.function.name === 'media_generate_image')!
      assert.match(tool.function.description, /actual authorization and protocol version/)
      assert.match(tool.function.description, /selected task reference images/)
      assert.equal(executions.length, 1)
    })
  }

  it('sends media resubmission rules in the general assistant system prompt across turns', async () => {
    const { bodies, executions, approvals } = await mediaSession({
      useNativeSystemPrompt: true, disableSkills: true, systemPrompt: undefined, employeeProfile: undefined,
    }, undefined, jobView, undefined, async session => { await session.prompt('What is the status of the original task?') })
    assert.equal(bodies.length, 2)
    for (const body of bodies) {
      assert.ok(body.tools?.some(tool => tool.function.name === 'media_generate_image'))
      const prompt = body.messages.filter(message => message.role === 'system').map(message => messageText(message.content)).join('\n')
      assert.match(prompt, /明确要求重新生成[^。]*独立的新任务/)
      assert.match(prompt, /提交状态未知时[^。]*只查询或恢复原任务/)
      assert.match(prompt, /确认被拒绝或尚未取得时[^。]*不要继续/)
      assert.match(prompt, /询问状态[^。]*不视为授权/)
    }
    assert.deepEqual(executions, [])
    assert.equal(approvals, 0)
  })

  it('injects a literal system prompt and registers strict TypeBox schemas without profile secrets', async () => {
    const { bodies, literalPrompt } = await mediaSession({})
    assert.ok(bodies[0].messages.some(message => message.role === 'system' &&
      typeof message.content === 'string' && message.content.includes(literalPrompt)))
    assert.ok(!JSON.stringify(bodies[0]).includes('Do not read this file'))
    const tools = bodies[0].tools ?? []
    assert.deepEqual(tools.map(tool => tool.function.name).filter(name => name.startsWith('media_')), mediaNames)
    const generation = tools.find(tool => tool.function.name === 'media_generate_image')!.function.parameters
    assert.equal(generation.additionalProperties, false)
    assert.deepEqual(generation.required, ['creativeBrief'])
    const properties = generation.properties as Record<string, Record<string, unknown>>
    assert.equal(properties.parameters.additionalProperties, false)
    assert.equal(properties.parameters.required, undefined)
    const nested = properties.parameters.properties as Record<string, Record<string, unknown>>
    assert.equal(nested.count.type, 'integer')
    assert.equal(nested.count.maximum, Number.MAX_SAFE_INTEGER)
    const cancel = tools.find(tool => tool.function.name === 'media_cancel_job')!.function.parameters
    assert.deepEqual(cancel.required, ['jobId', 'cancelUpstream'])
    const caps = tools.find(tool => tool.function.name === 'media_get_capabilities')!.function.parameters
    assert.equal(caps.additionalProperties, false)
    assert.ok(!JSON.stringify(tools).includes('apiKey'))
  })

  it('executes generation through the host without a duplicate raw-input approval', async () => {
    const request = { creativeBrief: 'A product photo' }
    const { bodies, executions, approvals } = await mediaSession({}, { name: 'media_generate_image', input: request }, { ...jobView, apiKey: 'private-key', url: 'https://secret.example', quote: { amount: '123' } })
    assert.equal(approvals, 0)
    assert.equal(executions.length, 1)
    assert.deepEqual(executions[0].input, request)
    assert.ok(executions[0].signal instanceof AbortSignal)
    const text = JSON.stringify(bodies[1].messages)
    assert.ok(text.includes('job-a'))
    assert.ok(!text.includes('private-key'))
    assert.ok(!text.includes('secret.example'))
    assert.ok(!text.includes('123'))
  })

  it('never exposes or executes host tools in a planner', async () => {
    const { bodies, executions } = await mediaSession({ disableTools: true }, { name: 'media_generate_image', input: generationInput })
    assert.equal(bodies[0].tools, undefined)
    assert.deepEqual(executions, [])
  })

  it('denies unknown media names even in full-local-auto', async () => {
    const { executions } = await mediaSession({ toolPolicy: { ...readOnlyPolicy, preset: 'full-local' } }, { name: 'media_unknown', input: {} })
    assert.deepEqual(executions, [])
  })

  it('does not register read-only side effects or unauthorized workspace side effects', async () => {
    for (const preset of ['read-only', 'workspace-edit'] as const) {
      const { bodies, executions } = await mediaSession({ toolPolicy: { ...readOnlyPolicy, preset, allowedTools: preset === 'read-only' ? [...mediaNames] : ['read'] } }, { name: 'media_generate_image', input: generationInput })
      assert.deepEqual(bodies[0].tools?.map(tool => tool.function.name).filter(name => name.startsWith('media_')), ['media_get_capabilities', 'media_get_job'])
      assert.deepEqual(executions, [])
    }
  })

  it('full-local-auto still calls the host facade and propagates cancellation intent', async () => {
    const { executions, approvals } = await mediaSession({ toolPolicy: { ...readOnlyPolicy, preset: 'full-local' } }, { name: 'media_cancel_job', input: { jobId: 'job-a', cancelUpstream: true } })
    assert.equal(approvals, 0)
    assert.equal(executions.length, 1)
    assert.deepEqual(executions[0].input, { jobId: 'job-a', cancelUpstream: true })
  })

  it('full-local-confirm delegates approval to the host without requiring a media allowlist', async () => {
    const { bodies, executions, approvals } = await mediaSession({ toolPolicy: { ...readOnlyPolicy, preset: 'full-local', approvalMode: 'confirm-each', allowedTools: ['read'] } }, { name: 'media_generate_image', input: generationInput })
    assert.deepEqual(bodies[0].tools?.map(tool => tool.function.name).filter(name => name.startsWith('media_')), mediaNames)
    assert.equal(executions.length, 1)
    assert.equal(approvals, 0)
  })

  it('rejects malformed generation input before the host executes', async () => {
    for (const input of [{ ...generationInput, url: 'https://unsafe.example' }, { ...generationInput, parameters: { aspectRatio: '1:1', count: 0 } },
      { creativeBrief: 'A product photo', localAssetIds: ['asset-a', 'asset-a'] }]) {
      const { executions } = await mediaSession({}, { name: 'media_generate_image', input })
      assert.deepEqual(executions, [])
    }
  })

  it('returns safe business errors but never exposes thrown transport errors', async () => {
    const thrown = await mediaSession({}, { name: 'media_get_job', input: { jobId: 'job-a' } }, new Error('private-key https://secret.example Bearer secret-token'))
    assert.ok(JSON.stringify(thrown.bodies[1]).includes('Media tool request failed.'))
    assert.ok(!JSON.stringify(thrown.bodies[1]).includes('private-key'))
    const denied = await mediaSession({}, { name: 'media_get_job', input: { jobId: 'job-a' } }, { ok: false, error: { code: 'MEDIA_DENIED', message: 'Media approval denied. https://secret.example Bearer private-token', apiKey: 'private-key' } })
    assert.ok(JSON.stringify(denied.bodies[1]).includes('MEDIA_DENIED'))
    assert.ok(!JSON.stringify(denied.bodies[1]).includes('private-key'))
    assert.ok(!JSON.stringify(denied.bodies[1]).includes('secret.example'))
    assert.ok(!JSON.stringify(denied.bodies[1]).includes('private-token'))
    const business = await mediaSession({}, { name: 'media_get_job', input: { jobId: 'job-a' } }, new AppError('PERMISSION_DENIED', { message: 'Media approval denied. https://secret.example Bearer private-token', details: { apiKey: 'private-key' }, cause: new Error('private-cause') }))
    assert.ok(JSON.stringify(business.bodies[1]).includes('PERMISSION_DENIED'))
    assert.ok(!JSON.stringify(business.bodies[1]).includes('private-key'))
    assert.ok(!JSON.stringify(business.bodies[1]).includes('private-cause'))
    assert.ok(!JSON.stringify(business.bodies[1]).includes('secret.example'))
    assert.ok(!JSON.stringify(business.bodies[1]).includes('private-token'))
  })

  it('preserves only whitelisted media error metadata through the SDK projection', async () => {
    const result = await mediaSession({}, { name: 'media_get_job', input: { jobId: 'job-a' } }, {
      ok: false, error: { code: 'INVALID_ARGUMENT', message: '规格不可用', businessCode: 'MEDIA_SIZE_UNSUPPORTED', field: 'parameters.size', stage: 'image-quote', recovery: 'query_original', secret: 'private-token' },
    })
    const text = JSON.stringify(result.bodies[1].messages.at(-1))
    assert.match(text, /MEDIA_SIZE_UNSUPPORTED/)
    assert.match(text, /parameters\.size/)
    assert.match(text, /image-quote/)
    assert.match(text, /query_original/)
    assert.doesNotMatch(text, /private-token|secret/)
  })

  it('returns capability and reference-asset business views without exposing raw host fields', async () => {
    const { bodies, executions, approvals } = await mediaSession({}, { name: 'media_get_capabilities', input: {} }, {
      capabilities: { protocolVersion: 1, tools: ['media_get_capabilities'], profiles: [] }, referenceAssets: [],
      quote: { amount: 'private-price' }, apiKey: 'private-key',
    })
    assert.equal(executions.length, 1)
    assert.equal(approvals, 0)
    const text = JSON.stringify(bodies[1].messages)
    assert.ok(text.includes('referenceAssets'))
    assert.ok(!text.includes('private-price'))
    assert.ok(!text.includes('private-key'))
  })

  it('preserves image reference identities and projects out private source fields', async () => {
    const source = { localAssetId: 'ref-a', source: 'attachment', attachmentId: 'attachment-a', displayName: 'product.png' }
    const generated = { localAssetId: 'ref-b', source: 'generated', sourceArtifactId: 'output-a', jobId: 'job-a' }
    const { bodies } = await mediaSession({}, { name: 'media_get_capabilities', input: {} }, {
      capabilities: { protocolVersion: 1, tools: ['media_get_capabilities'], profiles: [] }, referenceAssets: [],
      referenceSources: [{ ...source, path: 'C:/private/image.png' }, { ...generated, apiKey: 'private-key' }],
    })
    const message = bodies[1].messages.find(message => message.role === 'tool')!
    const result = JSON.parse(messageText(message.content))
    assert.deepEqual(result.referenceSources, [source, generated])
    assert.doesNotMatch(JSON.stringify(result), /private-key|C:\/private/)
    const description = bodies[0].tools!.find(tool => tool.function.name === 'media_generate_image')!.function.description
    assert.match(description, /operation.*edit/)
    assert.match(description, /localAssetIds/)
  })

  it('does not invent media tools when the host has no capabilities', async () => {
    const { bodies, executions } = await mediaSession({ mediaTools: undefined }, { name: 'media_generate_image', input: generationInput })
    assert.ok(!bodies[0].tools?.some(tool => tool.function.name.startsWith('media_')))
    assert.deepEqual(executions, [])
  })
})
