import type { AssistantMessage, AssistantMessageEvent, Tool, ToolCall } from '@earendil-works/pi-ai'
import { arrangementToolSummary } from '../../../src/shared/arrangement-tool-progress'
import { redactModelTraceText } from '../../common/redact'

const field = 'progress_summary'

export const arrangementToolSummaryPrompt = `【工具执行进度】每次调用工具时，必须在 ${field} 中用不超过 40 字的中文写「本次动作＋直接对象」。从本次工具、命令、子操作和参数确定动词。连续或并行调用同一工具时，每条都单独填写，按本次参数更新对象。
内置文件读取的文件名由客户端从实际路径提取，网页目标以实际访问的域名为准。搜索时保留真实查询中能区分本次调用的主题和条件，例如「搜索 12月22日黄金收盘价」「搜索 12月22日黄金日内高点」。先找工具时写「查找网页搜索工具」，执行下载脚本时写「下载 FRED 实际收益率和 VIX 数据」。
脚本、连接器和扩展工具按本次子操作写，例如「计算三笔金额的总额」「查询华东仓库库存」「查看发送消息的参数」「给张三发送12月22日日志回复」「查询消息发送状态」。只有实际发送调用才写发送。可从本次参数和已核实的上下文补上姓名、主题或日期。对象无法核实时也要填写具体动作。
提交前检查这句话能否区分同一任务的相邻调用。若含义过泛，补上本次参数中可确认的对象或条件。省略用途、任务总目标、下一步、括号、完整路径、完整网址、凭据、内部 ID、原始命令、正文和结果判断。用动词开头，省略「正在」和「已完成」等状态词。`

function summaryProperties({ parameters }: Tool): Record<string, unknown> | undefined {
  if (!('type' in parameters) || parameters.type !== 'object') return
  const properties = 'properties' in parameters ? parameters.properties : {}
  if (!properties || typeof properties !== 'object' || Array.isArray(properties) || Object.hasOwn(properties, field)) return
  return properties as Record<string, unknown>
}

export function withArrangementToolSummaries(tools: Tool[]): Tool[] {
  return tools.map(tool => {
    const properties = summaryProperties(tool)
    if (!properties) return tool
    const required = 'required' in tool.parameters && Array.isArray(tool.parameters.required) ? tool.parameters.required : []
    return { ...tool, parameters: { ...tool.parameters, properties: {
      ...properties,
      [field]: { type: 'string', description: '描述本次调用的具体动作与直接对象，保留能区分相邻调用的参数条件。', maxLength: 40 },
    }, required: [...new Set([...required, field])] } }
  })
}

/** Keep progress metadata out of Pi's executable arguments, approvals, and replayed calls. */
export async function* arrangementToolSummaryStream(source: AsyncIterable<AssistantMessageEvent>, tools: Tool[],
  summaries: Map<string, string>): AsyncGenerator<AssistantMessageEvent> {
  const decorated = new Set(tools.filter(tool => summaryProperties(tool)).map(tool => tool.name))
  const strip = (call: ToolCall, publish: boolean): ToolCall => {
    if (!decorated.has(call.name) || !call.arguments || !Object.hasOwn(call.arguments, field)) return call
    const { [field]: summary, ...args } = call.arguments
    if (publish && typeof summary === 'string' && summary.length <= 40 && redactModelTraceText(summary) === summary) {
      const parsed = arrangementToolSummary.safeParse(summary)
      if (parsed.success) summaries.set(call.id, parsed.data)
    }
    return { ...call, arguments: args }
  }
  const stripMessage = (message: AssistantMessage, publish = false): AssistantMessage => ({
    ...message, content: message.content.map(part => part.type === 'toolCall' ? strip(part, publish) : part),
  })
  for await (const event of source) {
    if (event.type === 'done') yield { ...event, message: stripMessage(event.message, event.reason === 'toolUse') }
    else if (event.type === 'error') yield { ...event, error: stripMessage(event.error) }
    else if (event.type === 'toolcall_end') yield { ...event, toolCall: strip(event.toolCall, false), partial: stripMessage(event.partial) }
    else yield { ...event, partial: stripMessage(event.partial) }
  }
}
