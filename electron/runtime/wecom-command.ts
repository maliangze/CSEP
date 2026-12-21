import { ConnectorInputError } from '../domain/connectors'
import { z } from 'zod'
import { runConnectorProcess, type ConnectorProcessOptions } from './connector-process'
import { WECOM_METHODS, WECOM_SERVICES, validateWecomPayload, wecomMethod } from './wecom-methods'
export { WECOM_SERVICES } from './wecom-methods'
const word = /^[a-z][a-z0-9_]*$/
export const WECOM_GROUP_SEND = 'csep.message.group.send'
const groupSendInput = z.object({
  group_name: z.string().min(1).max(240).regex(/^[^\p{Cc}\p{Bidi_Control}]+$/u).refine(value => !!value.trim()),
  content: z.string().min(1).max(20480).refine(value => !!value.trim() && Buffer.byteLength(value, 'utf8') <= 20480),
}).strict()

export function wecomGroupSendInput(args: string[]): z.infer<typeof groupSendInput> {
  const index = args.indexOf('--json')
  let payload: unknown
  try { payload = JSON.parse(args[index + 1]) } catch { throw new ConnectorInputError('请提供准确的群名和消息正文。') }
  const parsed = groupSendInput.safeParse(payload)
  if (!parsed.success) throw new ConnectorInputError('请提供准确的群名和消息正文，正文不得超过 20480 字节。')
  return parsed.data
}

export const wecomGroupSendSchema = {
  method: WECOM_GROUP_SEND,
  source: 'CSEP local helper (not a CLI method)',
  description: 'Send markdown as the connected bot to exactly one group matched by exact name in the bot’s latest up to 20 sessions. Never sends if no match or multiple matches.',
  request: {
    type: 'object', additionalProperties: false, required: ['group_name', 'content'],
    properties: { group_name: { type: 'string', minLength: 1, maxLength: 240 }, content: { type: 'string', minLength: 1, maxLength: 20480, description: 'Markdown, maximum 20480 UTF-8 bytes' } },
  },
  execute: { args: [WECOM_GROUP_SEND, '--json', JSON.stringify({ group_name: '目标群名', content: '你好' })] },
}
// Read-only methods with cursor and next_cursor in the pinned request/response contracts.
const paginated = new Set([
  'chat.groups.list', 'chat.messages.list', 'mail.search', 'doc.search', 'sheet.cells.find', 'sheet.version.list',
  'smartsheet.charts.list', 'smartsheet.fields.list', 'smartsheet.records.list', 'smartsheet.views.list',
  'calendar.schedules.search', 'meeting.list', 'meeting.search', 'meeting.original.get', 'meeting.rooms.search',
  'todo.list', 'disk.files.list', 'disk.files.search',
])

function commandPath(parts: string[]): void {
  if (parts.join('.') === WECOM_GROUP_SEND) return
  if (parts.length < 1 || parts.length > 6 || !WECOM_SERVICES.has(parts[0]) || parts.some(part => !word.test(part)) ||
      !WECOM_METHODS.some(name => name === parts.join('.') || name.startsWith(parts.join('.') + '.'))) {
    throw new ConnectorInputError('请先调用 wecom_schema 查询当前版本的正式业务方法。')
  }
}

function methodParts(path: string[]): string[] {
  return path.flatMap(part => part.split(/[. ]/u))
}

export function wecomSchemaArgs(path: string): string[] {
  if (path.length > 160) throw new ConnectorInputError('企业微信命令路径过长。')
  if (path.includes('.')) {
    const parts = path.split('.')
    commandPath(parts)
    wecomMethod(path)
    return ['schema', 'get', path]
  }
  const parts = path.split(' ')
  commandPath(parts)
  return parts.length === 1 ? [...parts, '--schema'] : WECOM_METHODS.includes(parts.join('.')) ? ['schema', 'get', parts.join('.')] : [...parts, '--help']
}

/** Execution is restricted to exact methods exported by the pinned CLI, including nested domains. */
export function validateWecomArgs(args: string[]): string[] {
  if (args.length > 24 || args.some(arg => typeof arg !== 'string' || arg.length > 64000 || arg.includes('\0'))) throw new ConnectorInputError('企业微信调用参数无效。')
  const firstFlag = args.findIndex(arg => arg.startsWith('-'))
  const end = firstFlag < 0 ? args.length : firstFlag
  const path = methodParts(args.slice(0, end))
  commandPath(path)
  if (path.length < 2) throw new ConnectorInputError('请输入业务方法，并先核对 wecom_schema。')
  const method = path.join('.')
  if (method !== WECOM_GROUP_SEND) wecomMethod(method)
  const seen = new Set<string>()
  const normalized = [...path]
  for (let index = end; index < args.length; index++) {
    const flag = args[index]
    if (!['--json', '--page-count'].includes(flag) || seen.has(flag)) throw new ConnectorInputError('仅支持 --json 和 --page-count；身份、输出路径及配置由客户端管理。')
    seen.add(flag)
    const value = args[++index]
    if (flag === '--page-count') {
      if (!/^(?:[1-9]|10)$/.test(value ?? '')) throw new ConnectorInputError('分页数量应为 1 至 10。')
      if (!paginated.has(method)) throw new ConnectorInputError('该企业微信方法没有可用的自动分页契约。')
      normalized.push(flag, value)
    } else {
      let payload: unknown
      try { payload = JSON.parse(value) } catch { throw new ConnectorInputError('--json 必须是有效 JSON 对象。') }
      if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw new ConnectorInputError('--json 必须是对象。')
      const check = (item: unknown, depth = 0): void => {
        if (depth > 20) throw new ConnectorInputError('JSON 层级过深。')
        if (!item || typeof item !== 'object') return
        for (const [key, nested] of Object.entries(item)) {
          if (/^(?:__proto__|constructor|prototype|.*token|.*secret|authorization|headers?|config|endpoint|local_?path|output(?:_dir)?)$/i.test(key)) throw new ConnectorInputError('企业微信连接器不接受凭据、网络配置或未授权的本地路径。')
          check(nested, depth + 1)
        }
      }
      check(payload)
      if (method === WECOM_GROUP_SEND) {
        if (!groupSendInput.safeParse(payload).success) throw new ConnectorInputError('请提供准确的群名和消息正文，正文不得超过 20480 字节。')
      } else validateWecomPayload(method, payload as Record<string, unknown>)
      normalized.push(flag, JSON.stringify(payload))
    }
  }
  if (!seen.has('--json')) {
    if (method === WECOM_GROUP_SEND) throw new ConnectorInputError('请提供准确的群名和消息正文。')
    validateWecomPayload(method, {})
  }
  return normalized
}

export function wecomExecutionMethod(args: string[]): string {
  return args.slice(0, args.findIndex(arg => arg.startsWith('-')) === -1 ? undefined : args.findIndex(arg => arg.startsWith('-'))).join('.')
}

export interface WecomProcessOptions extends Omit<ConnectorProcessOptions, 'environment'> { token?: string }
export type WecomRunner = (options: WecomProcessOptions) => ReturnType<typeof runConnectorProcess>
export const runWecom: WecomRunner = options => runConnectorProcess({ ...options, preferStdout: true, environment: {
  WECOM_CLI_CONFIG_DIR: options.directory,
  ...(options.token ? { WECOM_CLI_ACCESS_TOKEN: options.token } : {}),
} })

export function wecomAuthorizationUrl(output: string): string | undefined {
  const match = /https:\/\/work\.weixin\.qq\.com\/ai\/qc\/gen\?[A-Za-z0-9_%=&+./~-]+(?=\r?\n)/.exec(output)
  if (!match) return undefined
  const url = new URL(match[0])
  if (url.origin !== 'https://work.weixin.qq.com' || url.pathname !== '/ai/qc/gen' || url.username || url.password || url.hash || url.searchParams.get('source') !== 'wecom_cli_external' || url.searchParams.getAll('scode').length !== 1 || !url.searchParams.get('scode')) throw new Error('Unexpected WeCom authorization URL.')
  return url.href
}
