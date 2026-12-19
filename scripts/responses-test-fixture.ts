import type { ServerResponse } from 'node:http'

type Fields = Record<string, unknown>
type CallDelta = { index: number; id?: string; function: { name?: string; arguments?: string } }
type Delta = { content?: string; reasoning_content?: string; tool_calls?: CallDelta[] }

/** Project wire items into the transcript used by business-scenario assertions. */
export function fixtureTranscript(body: Fields) {
  if (!Array.isArray(body.input)) throw new Error('Expected Responses input')
  const messages: Array<Fields & { role: string; content: unknown }> = []
  const names = new Map<string, string>()
  for (const item of body.input) {
    if (item.type === 'function_call') {
      names.set(item.call_id, item.name)
      const call = { type: 'function', id: item.call_id, function: { name: item.name, arguments: item.arguments } }
      messages.push({ role: 'assistant', content: null, tool_calls: [call] })
    } else if (item.type === 'function_call_output') {
      messages.push({ role: 'tool', name: names.get(item.call_id), tool_call_id: item.call_id, content: item.output })
    } else if (item.role) {
      const parts = item.content
      const content = !Array.isArray(parts) ? parts : parts.some(part => part.type === 'input_image')
        ? parts.map(part => part.type === 'input_image' ? { type: 'image_url', image_url: { url: part.image_url, detail: part.detail } } : { type: 'text', text: part.text })
        : parts.map(part => part.text).join('\n')
      messages.push({ role: item.role, content })
    }
  }
  return { ...body, messages, ...(Array.isArray(body.tools) ? { tools: body.tools.map(tool => ({ type: tool.type, function: tool })) } : {}) }
}

const streams = new WeakMap<ServerResponse, { items: Map<string, Fields>; finish?: string }>()
function event(type: string, fields: Fields) {
  return `event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n`
}

export function mockResponse(model: string, id: string, delta: Fields): Response {
  const call = (delta.tool_calls as CallDelta[] | undefined)?.[0]
  const item = call ? { type: 'function_call', id: 'fc_' + id, call_id: call.id, ...call.function }
    : { type: 'message', role: 'assistant', id: 'msg_' + id, content: [{ type: 'output_text', text: delta.content }] }
  const frames = event('response.output_item.done', { output_index: 0, item }) +
    event('response.completed', { response: { id: 'resp_' + id, model, status: 'completed', output: [item] } })
  return new Response(frames, { headers: { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store' } })
}

export function writeResponseDelta(response: ServerResponse, value: unknown, finish: string | null = null): void {
  const state = streams.get(response) ?? { items: new Map<string, Fields>() }
  streams.set(response, state)
  const delta = value as Delta
  function update(key: string, initial: Fields, kind: string, fragment: string) {
    const existing = state.items.get(key)
    const item = existing ?? initial
    state.items.set(key, item)
    const output_index = [...state.items.keys()].indexOf(key)
    if (!existing) response.write(event('response.output_item.added', { output_index, item }))
    if (fragment) response.write(event(kind, { output_index, item_id: item.id, delta: fragment }))
    return item
  }
  for (const call of delta.tool_calls ?? []) {
    const item = update('call-' + call.index, { type: 'function_call', id: 'fc_' + call.id, call_id: call.id,
      name: call.function.name, arguments: '' }, 'response.function_call_arguments.delta', call.function.arguments ?? '')
    item.arguments = String(item.arguments) + (call.function.arguments ?? '')
  }
  if (typeof delta.reasoning_content === 'string') {
    const item = update('thinking', { type: 'reasoning', id: 'rs_fixture', summary: [] }, 'response.reasoning_summary_text.delta', delta.reasoning_content)
    const summary = item.summary as Array<{ type: string; text: string }>
    item.summary = [{ type: 'summary_text', text: (summary[0]?.text ?? '') + delta.reasoning_content }]
  }
  if (typeof delta.content === 'string') {
    const item = update('text', { type: 'message', role: 'assistant', id: 'msg_fixture', content: [] }, 'response.output_text.delta', delta.content)
    const content = item.content as Array<{ type: string; text: string }>
    item.content = [{ type: 'output_text', text: (content[0]?.text ?? '') + delta.content }]
  }
  if (finish) {
    state.finish = finish
    let output_index = 0
    for (const item of state.items.values()) response.write(event('response.output_item.done', { output_index: output_index++, item }))
  }
}

export function endResponse(response: ServerResponse, inputTokens = 0, outputTokens = 0): void {
  const state = streams.get(response)
  if (state?.finish) {
    const status = state.finish === 'length' ? 'incomplete' : 'completed'
    response.write(event('response.' + status, { response: { status, output: [...state.items.values()],
      usage: { input_tokens: inputTokens, output_tokens: outputTokens, total_tokens: inputTokens + outputTokens } } }))
  }
  response.end()
}
