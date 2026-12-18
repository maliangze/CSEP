import type { ApiDiagnostic } from '../../../src/shared/api-diagnostic'
import { submitPlanTool } from '../../domain/plan-submission'
import type { PlanSubmission } from './pi-agent-runtime'
import type { PiAssistantMessage, PiAssistantMessageEvent } from './pi-coding-agent-adapter'

export function toolsUnsupported(diagnostic: ApiDiagnostic): boolean {
  if (diagnostic.httpStatus !== 400 && diagnostic.httpStatus !== 422) return false
  const body = diagnostic.body
  const error = body && typeof body === 'object' && !Array.isArray(body) ? body.error : undefined
  const param = error && typeof error === 'object' && !Array.isArray(error) ? error.param : undefined
  return (['unsupported_parameter', 'unknown_parameter'].includes(String(diagnostic.code)) && (diagnostic.field ?? param) === 'tools') ||
    diagnostic.code === 'tools_not_supported' || /\b(?:does not support (?:tools|tool calls|function calling)|tools (?:are )?not supported|unsupported parameter: ['"`]?tools\b)/i.test(diagnostic.message ?? '')
}

function withoutCalls(message: PiAssistantMessage): PiAssistantMessage {
  return { ...message, content: message.content.filter(part => part.type !== 'toolCall') }
}

// Consume the terminal call before Pi's executable tool loop. Its streaming JSON parser
// can complete partial documents, so validate the original deltas, not call.arguments.
export async function* planSubmissionStream(source: AsyncIterable<PiAssistantMessageEvent>,
  submit: (result: PlanSubmission) => void): AsyncGenerator<PiAssistantMessageEvent> {
  const args = new Map<number, string>()
  const ended = new Set<number>()
  for await (const event of source) {
    if (event.type === 'toolcall_start') { args.set(event.contentIndex, ''); continue }
    if (event.type === 'toolcall_delta') {
      args.set(event.contentIndex, (args.get(event.contentIndex) ?? '') + event.delta)
      continue
    }
    if (event.type === 'toolcall_end') { ended.add(event.contentIndex); continue }
    if (event.type === 'error') { yield { ...event, error: withoutCalls(event.error) }; continue }
    if (event.type !== 'done') { yield { ...event, partial: withoutCalls(event.partial) }; continue }
    const calls = event.message.content.filter(part => part.type === 'toolCall')
    const call = calls[0]
    const index = call ? event.message.content.indexOf(call) : -1
    const raw = args.get(index)
    if (calls.length > 1 || args.size > 1) submit({ kind: 'multiple' })
    else if (!call) submit({ kind: 'missing' })
    else if (call.name !== submitPlanTool.function.name) submit({ kind: 'unexpected' })
    else if (event.reason !== 'toolUse' || !call.id || !ended.has(index) || !raw) submit({ kind: 'incomplete' })
    else submit({ kind: 'submitted', raw })
    const reason = event.reason === 'toolUse' ? 'stop' : event.reason
    yield { ...event, reason, message: { ...withoutCalls(event.message), stopReason: reason } }
  }
}
