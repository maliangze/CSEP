import { runConnectorProcess, type ConnectorProcessOptions } from './connector-process'
import { normalizeConnectorJsonArgs } from './connector-command'
import { ConnectorInputError, type ConnectorCommandDecision, type ConnectorCommandResult, type ScheduledExternalOperation } from '../domain/connectors'
import { scheduledDingTalkActionLabels } from '../../src/shared/scheduled-tasks'
import { scheduledDingTalkAttachmentPath } from '../../src/shared/scheduled-delivery-evidence'
import { toolApprovalSummarySchema } from '../../src/shared/tool-approval'

export const DINGTALK_PRODUCTS = new Set(['aisearch', 'aitable', 'attendance', 'calendar', 'chat', 'contact', 'dev', 'devapp', 'devdoc', 'ding', 'doc', 'drive', 'event', 'hrbrain', 'html', 'live', 'mail', 'markdown', 'mind', 'minutes', 'oa', 'report', 'log', 'sheet', 'sport', 'todo', 'wiki', 'whiteboard', 'agoal', 'contract', 'dingtalk-tag', 'pat'])
const forbiddenFlag = /^--?(?:profile|client[-_]?id|client[-_]?secret|token|access[-_]?token|refresh[-_]?token|mcp[-_]?url|pre[-_]?url|config(?:[-_]?dir)?|channel|debug|verbose|mock|format|f|yes|y|help|h|jq|output[-_]?file)(?:=|$)/i

export function validateDingTalkArgs(input: string[]): string[] {
  input = normalizeConnectorJsonArgs(input)
  if (input.length < 2 || !DINGTALK_PRODUCTS.has(input[0])) throw new ConnectorInputError('不支持该钉钉命令，请先调用 dingtalk_schema 查询正式命令。')
  if (input.some(arg => forbiddenFlag.test(arg))) throw new ConnectorInputError('参数包含客户端管理的配置或受限选项，请移除身份、输出、调试及确认参数，并查询 dingtalk_schema。')
  // These commands export credentials, execute arbitrary local programs, or manage the CLI itself.
  const flagIndex = input.findIndex(arg => arg.startsWith('-'))
  const command = input.slice(0, flagIndex === -1 ? input.length : flagIndex)
  if (command.some(arg => /^(?:credentials?|secrets?|exec|shell|install|upgrade|serve|listen|consume|start|connect)$/i.test(arg)) || input.includes('--')) throw new ConnectorInputError('该命令涉及客户端配置或常驻进程，不支持通过业务连接器执行。')
  return [...input, '--format', 'json', '--yes']
}

type ReadCommand = [path: string, required: readonly string[], optional?: readonly string[], switches?: readonly string[]]
// Exact read contracts, not permission by product, command prefix, or claimed effect.
const readCommands: readonly ReadCommand[] = [
  ['aisearch person', ['--query', '--dimension']],
  ['aisearch enterprise', ['--queries', '--types'], ['--time-range']],
  ['contact user get-self', []], ['contact user get', ['--ids']],
  ['contact user search', ['--query']], ['contact user search-mobile', ['--mobile']],
  ['contact dept search', ['--query']], ['contact dept get-info', ['--dept']],
  ['chat +chat-search', ['--query']], ['chat +chat-members-list', ['--group']],
  ['chat +unread-chats', []], ['chat +conversation-list', [], [], ['--page-all']],
  ['chat +chat-messages', [], ['--group', '--user', '--conversation-id', '--start', '--end'], ['--page-all', '--no-reactions']],
  ['chat message list-all', ['--start', '--end'], [], ['--page-all', '--no-reactions']],
]

const tableScope = ['--base-id', '--table-id']
const recordQueryFlags = ['--cursor', '--field-ids', '--filters', '--limit', '--page-limit', '--query', '--record-ids', '--sort', '--view-id']
const recordStatsFlags = ['--data-version', '--filters', '--limit', '--sort']
// Scheduled classification does not change the interactive approval allowlist.
const scheduledTableReads: readonly ReadCommand[] = [
  ['aitable base search', ['--query'], ['--cursor']],
  ['aitable base list', [], ['--cursor', '--limit']],
  ['aitable base get', ['--base-id']],
  ['aitable table get', ['--base-id'], ['--table-ids']],
  ['aitable table list', ['--base-id'], ['--table-ids']],
  ['aitable field get', tableScope, ['--field-ids']],
  ['aitable record get', [...tableScope, '--record-ids'], ['--field-ids']],
  ['aitable record list', tableScope, recordQueryFlags, ['--all']],
  ['aitable record query', tableScope, recordQueryFlags, ['--all']],
  ['aitable record stats', [...tableScope, '--stats'], [...recordStatsFlags, '--keyword', '--search-field-ids']],
  ['aitable record group-stats', [...tableScope, '--stats'], [...recordStatsFlags, '--group']],
]
// DWS 1.0.68 exposes both report shortcuts and the native leaf commands.
// Validate the exact flags before treating them as reads in an unattended run.
const scheduledBusinessReads: readonly ReadCommand[] = [
  ['report +inbox-list', ['--start', '--end'], ['--cursor', '--size', '--limit', '--sender-user-ids']],
  ['report inbox list', ['--start', '--end'], ['--cursor', '--size', '--limit', '--sender-user-ids']],
  ['report +outbox-list', [], ['--start', '--end', '--cursor', '--size', '--limit', '--template-name']],
  ['report outbox list', [], ['--start', '--end', '--cursor', '--size', '--limit', '--template-name', '--modified-start', '--modified-end']],
  ['report entry get', ['--report-id']], ['report entry stats', ['--report-id']],
  ['report +report-latest', [], ['--keyword']], ['report +template-search', ['--query']],
  ['report template list', []], ['report template get', ['--name']],
  ['contact dept list-children', ['--dept']], ['contact dept list-members', ['--depts']],
  ['calendar event list', [], ['--start', '--end', '--calendar-id', '--cursor', '--limit']],
  ['calendar book list', []], ['calendar book get', ['--id']],
  ['todo task list', [], ['--page', '--size', '--status'], ['--query-all']],
  ['todo task list-sub', ['--task-id']], ['todo comment list', ['--task-id'], ['--page', '--size']],
]
const psqlAliases: Readonly<Record<string, string>> = { '-d': '--database', '-c': '--command', '-t': '--table', '-l': '--list', '-x': '--expanded' }

function readFlags(args: string[], required: readonly string[], optional: readonly string[] = [], switches: readonly string[] = [], aliases?: Readonly<Record<string, string>>): Map<string, string> | undefined {
  const fields = new Map<string, string>()
  for (let index = 0; index < args.length; index++) {
    // Accept the same literal values in --flag value and --flag=value form.
    const arg = args[index]
    const separator = arg.indexOf('=')
    const flag = separator < 0 ? arg : arg.slice(0, separator)
    const key = aliases && Object.hasOwn(aliases, flag) ? aliases[flag] : flag
    if (fields.has(key)) return
    if (separator < 0 && switches.includes(key)) { fields.set(key, ''); continue }
    if (!required.includes(key) && !optional.includes(key)) return
    const value = separator < 0 ? args[++index] : arg.slice(separator + 1)
    if (!value?.trim() || value.startsWith('-')) return
    fields.set(key, value)
  }
  if (required.every(key => fields.has(key))) return fields
}

export function scheduledDingTalkQueryAction(input: string[]): string | undefined {
  let args: string[]
  try { args = validateDingTalkArgs(input).slice(0, -3) } catch { return undefined }
  if (args[0] === 'aitable' && args[1] === 'psql') {
    const fields = readFlags(args.slice(2), ['--database'], ['--command', '--table', '--limit', '--timeout'], ['--list', '--expanded', '--all-properties'], psqlAliases)
    if (!fields || ['--command', '--table', '--list'].filter(flag => fields.has(flag)).length !== 1) return undefined
    // DWS psql accepts only read queries; keep this allowlist to documented SELECT usage.
    return !fields.has('--command') || /^\s*SELECT\b/i.test(fields.get('--command')!) ? 'aitable psql' : undefined
  }
  const matched = [...readCommands, ...scheduledTableReads, ...scheduledBusinessReads].find(([path, required, optional, switches]) => {
    const parts = path.split(' ')
    return parts.every((part, index) => args[index] === part) && !!readFlags(args.slice(parts.length), required, optional, switches)
  })
  return matched?.[0]
}

export function isScheduledDingTalkReadOnly(input: string[]): boolean {
  return scheduledDingTalkQueryAction(input) !== undefined
}

/** A partial page or a successful transport carrying an unsuccessful business result is not evidence. */
export function scheduledDingTalkQueryComplete(input: string[], result: ConnectorCommandResult): boolean {
  let payload: unknown
  try { payload = JSON.parse(result.text) } catch { return false }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return false
  const value = payload as Record<string, unknown>
  const data = value.data as Record<string, unknown> | undefined
  const nested = value.result as Record<string, unknown> | undefined
  if (value.ok === false || value.success === false || value.complete === false || value.partial === true || value.hasMore === true ||
      data?.complete === false || nested?.hasMore === true || nested?.partial === true || nested?.success === false) return false
  const action = scheduledDingTalkQueryAction(input)
  if (action === 'report +inbox-list' || action === 'report +outbox-list') {
    return value.ok === true && data?.complete === true && Array.isArray(data.reports)
  }
  if (action === 'report inbox list' || action === 'report outbox list') {
    const args = validateDingTalkArgs(input).slice(3, -3)
    const cursor = args.findIndex(arg => arg === '--cursor' || arg.startsWith('--cursor='))
    const firstPage = cursor < 0 || (args[cursor] === '--cursor' ? args[cursor + 1] === '0' : args[cursor] === '--cursor=0')
    return firstPage && value.success === true && value.hasMore === false && Array.isArray(value.result)
  }
  return true
}

export function evaluateDingTalkCommand(input: string[]): ConnectorCommandDecision | undefined {
  let args: string[]
  try { args = validateDingTalkArgs(input).slice(0, -3) } catch { return undefined }
  if (matchDingTalkReadCommand(args)) return { kind: 'read' }
  const targetType = args[0] === 'chat' && args[1] === '+dm' ? 'person'
    : args[0] === 'chat' && args[1] === '+send-to-group' ? 'group' : undefined
  if (!targetType) return
  const targetKey = targetType === 'person' ? '--to' : '--group'
  const fields = readFlags(args.slice(2), [targetKey, '--content'])
  if (!fields) return
  const summary = toolApprovalSummarySchema.safeParse({ kind: 'dingtalk-message', targetType,
    target: fields.get(targetKey), body: fields.get('--content') })
  if (summary.success) return { kind: 'approval', summary: summary.data }
}

export function matchDingTalkReadCommand(args: string[]): { path: string; fields: ReadonlyMap<string, string> } | undefined {
  for (const [path, required, optional, switches] of readCommands) {
    const parts = path.split(' ')
    if (!parts.every((part, index) => args[index] === part)) continue
    const fields = readFlags(args.slice(parts.length), required, optional, switches)
    if (fields) return { path, fields }
  }
}

export function matchDingTalkMessageSend(args: string[]): { group?: string; person?: string; action: '发送消息' | '发送文件' } | undefined {
  if (args[0] !== 'chat') return
  if (args[1] === 'message' && args[2] === 'send') {
    const fields = readFlags(args.slice(3), ['--open-dingtalk-id', '--content'], ['--idempotency-key'])
    if (fields) return { person: fields.get('--open-dingtalk-id'), action: '发送消息' }
    return
  }
  if (args[1] !== '+messages-send') return
  const fields = readFlags(args.slice(2), [], ['--text', '--file', '--identity', '--msg-type', '--group', '--open-dingtalk-id'],
    ['--wait-delivery'], { '--as': '--identity', '--chat-id': '--group' })
  if (!fields) return
  const person = fields.get('--open-dingtalk-id')
  const group = fields.get('--group')
  if (!!person === !!group) return
  const type = fields.get('--msg-type')
  return { person, group, action: type === 'file' && fields.has('--file') ? '发送文件' : '发送消息' }
}

function scheduledDingTalkReplayIdentity(input: string[], bindingRevision: string): string[] | undefined {
  let args: string[]
  try { args = validateDingTalkArgs(input).slice(0, -3) } catch { return undefined }
  if (args[0] !== 'chat' || args[1] !== '+messages-send') return
  const fields = readFlags(args.slice(2), ['--text'], ['--identity', '--msg-type', '--group', '--open-dingtalk-id'], ['--wait-delivery'],
    { '--as': '--identity', '--chat-id': '--group' })
  if (!fields || (fields.get('--identity') ?? 'user') !== 'user' || (fields.get('--msg-type') ?? 'text') !== 'text') return
  // Only flags with direct ID semantics are eligible, not names resolved at send time or file paths.
  const group = fields.get('--group')
  const person = fields.get('--open-dingtalk-id')
  const target = group ?? person
  if (!!group === !!person || !target || !/^[a-zA-Z0-9_.+=/-]{1,256}$/.test(target)) return
  return [bindingRevision, 'chat +messages-send', group ? 'group' : 'person', target, fields.get('--text')!]
}

export function describeScheduledDingTalkOperation(args: string[], bindingRevision?: string): ScheduledExternalOperation {
  const dingTalkAction = (Object.keys(scheduledDingTalkActionLabels) as (keyof typeof scheduledDingTalkActionLabels)[])
    .find(path => path.split(' ').every((part, index) => args[index] === part))
  const localAttachmentPath = scheduledDingTalkAttachmentPath(args)
  const description = { ...(dingTalkAction ? { dingTalkAction } : {}), ...(localAttachmentPath ? { localAttachmentPath } : {}) }
  if (dingTalkAction === 'aitable psql') {
    const withoutVerbose = args.filter((arg, index) => index < 2 || !/^--verbose(?:=|$)/i.test(arg))
    // Classify the rejected diagnostic for reporting only; execution still validates the original flags.
    if (withoutVerbose.length === args.length - 1 && isScheduledDingTalkReadOnly(withoutVerbose)) {
      return { identity: ['command', args], ...description, readDiagnostic: true, diagnostic: true }
    }
  }
  const decision = evaluateDingTalkCommand(args)
  if (decision?.kind === 'approval' && decision.summary.kind === 'dingtalk-message') {
    const { target, body, targetType } = decision.summary
    return { identity: ['message', targetType, target, body], target, occurrenceScoped: true, ...description }
  }
  const replayIdentity = bindingRevision ? scheduledDingTalkReplayIdentity(args, bindingRevision) : undefined
  let target = replayIdentity?.[3]
  if (dingTalkAction === 'aitable record update' || dingTalkAction === 'aitable record create' || dingTalkAction === 'aitable record delete') {
    const flags = args.slice(3)
    const id = (name: string) => {
      const values = flags.flatMap((arg, index) => arg === name ? [flags[index + 1]] : arg.startsWith(`${name}=`) ? [arg.slice(name.length + 1)] : [])
      return values.length === 1 && values[0] && /^[a-zA-Z0-9_][a-zA-Z0-9_-]{0,126}$/.test(values[0]) ? values[0] : undefined
    }
    const base = id('--base-id'), table = id('--table-id')
    if (base && table) target = `${base}/${table}`
  }
  return { identity: ['command', args], ...description, ...(target ? { target } : {}),
    ...(dingTalkAction === 'chat +messages-send' ? { occurrenceScoped: true as const } : {}), ...(replayIdentity ? { replayIdentity } : {}) }
}

export function dingTalkFailureReason(text: string): ConnectorCommandResult['scheduledReason'] {
  try {
    const value: unknown = JSON.parse(text)
    if (!value || typeof value !== 'object') return
    if ('error' in value && value.error && typeof value.error === 'object') {
      const error = value.error
      if ('category' in error && (error.category === 'auth' || error.category === 'authentication')) return 'authentication-required'
    }
    if ('summary' in value && typeof value.summary === 'string' &&
      /^(?:base|table|field|record|view) not found$/i.test(value.summary.trim())) return 'resource-not-found'
  } catch { /* Unstructured connector output is not safe to retain in history. */ }
}

export function dingTalkSchemaArgs(path: string): string[] {
  const args = ['schema', path, '--compact', '--format', 'json']
  if (!path.includes(' ')) args.push('--jq', '{kind,level,count,product:{id:.product.id,tools:[.product.tools[]|{cli_path,agent_summary,effect,risk,availability}]}}')
  return args
}

export type DingTalkProcessOptions = Omit<ConnectorProcessOptions, 'environment'> & { keychainDirectory: string }
export type DingTalkRunner = (options: DingTalkProcessOptions) => ReturnType<typeof runConnectorProcess>
export const runDingTalk: DingTalkRunner = options => runConnectorProcess({ ...options, environment: {
  DWS_CONFIG_DIR: options.directory, DWS_KEYCHAIN_DIR: options.keychainDirectory, DWS_LANG: 'zh', DWS_NO_UPDATE_CHECK: '1',
} })
