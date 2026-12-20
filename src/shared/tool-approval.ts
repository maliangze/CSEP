import { z } from 'zod'
import { MAIL_ASSISTANT_TOOL, MAIL_ATTACHMENT_MAX_BYTES, MAIL_ATTACHMENT_MAX_COUNT, mailAddressSchema, mailAttachmentNameSchema } from './mail-assistant'
import type { TaskExecutionEvent, ToolAuthorizationRequest } from './types'
import { ORIGINAL_DOCUMENT_REPLACE_TOOL } from './python-tool'

export const OFFICE_TOOL_NAME = 'mcp__officecli__officecli'
export const CAD_BUILD_TOOL_NAME = 'cad_toolbox_execute'
export const NATIVE_FIXTURE_EXTERNAL_WRITE = 'native_fixture_external_write'
export const isFileWriteApproval = (tool: string) => tool === 'file_edit_once' || tool === 'file_save_as' || tool === ORIGINAL_DOCUMENT_REPLACE_TOOL

export function removeResolvedFileApproval(requests: ToolAuthorizationRequest[], event: TaskExecutionEvent): ToolAuthorizationRequest[] {
  const { data } = event
  if (event.type !== 'approval_resolved' || !data || typeof data !== 'object' || !('requestId' in data) || typeof data.requestId !== 'string') return requests
  return requests.filter(request => !(isFileWriteApproval(request.toolName) || request.toolName === 'file_select_original') ||
    request.requestId !== data.requestId || request.runId !== event.runId || request.taskId !== event.taskId)
}
export const nativeFixtureExternalWriteSchema = z.object({
  operation: z.literal('replace-existing'),
  location: z.literal('workspace').optional(),
  target: z.string().max(4096).regex(/^[A-Za-z]:\\[^\p{Cc}\p{Bidi_Control}]+$/u),
}).strict()

export const approvalFileName = z.string().min(1).max(120).regex(/^[^/\\:\u202a-\u202e\u2066-\u2069]+$/u)
  .refine(name => [...name].every(char => char.charCodeAt(0) >= 32 && char.charCodeAt(0) !== 127))
const browserOrigin = z.string().max(300).refine(value => {
  try {
    const url = new URL(value)
    return (url.protocol === 'https:' || url.protocol === 'http:') && value === url.origin
  } catch { return false }
})

export function approvalBrowserOrigin(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  try {
    const url = new URL(value)
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return undefined
    const parsed = browserOrigin.safeParse(url.origin)
    return parsed.success ? parsed.data : undefined
  } catch { return undefined }
}

const workspaceBrowserActions = {
  navigate: '打开指定网页并让 AI 读取内容',
  navigate_back: '返回上一页',
  snapshot: '读取当前网页并让 AI 分析',
  visual_snapshot: '将当前网页视口截图发送给 AI 模型分析（可能包含个人信息）',
  click: '点击网页元素，可能触发表单提交',
  type: '向网页输入内容，网站可能立即读取',
  fill_form: '填写网页表单，网站可能立即读取',
  select_option: '更改网页选项',
  press_key: '向网页发送按键，可能触发表单提交',
  tabs: '读取或管理当前对话的标签页',
  close: '关闭当前网页标签页',
  wait_for: '让 AI 检查网页是否显示指定文字',
  scroll: '滚动当前网页',
  extract: '提取当前网页内容并让 AI 分析',
  extract_batch: '并行提取当前网页多个区域的内容',
  collect_table: '翻页并采集当前网页表格供本次任务使用',
  download: '访问文件链接或点击下载按钮并保存到本次工作成果',
  take_screenshot: '截取网页并保存到本次工作成果',
  click_sequence: '批量点击或填写网页控件，网站可能立即读取',
} as const

export type WorkspaceBrowserAction = keyof typeof workspaceBrowserActions

export const toolApprovalSummarySchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('office'), operation: z.enum(['edit', 'batch', 'write', 'import-doc', 'export-doc']),
    files: z.array(approvalFileName).min(1).max(3), additionalFiles: z.boolean() }).strict(),
  z.object({ kind: z.literal('browser-navigate'), origin: browserOrigin.optional() }).strict(),
  z.object({ kind: z.literal('browser-click') }).strict(),
  z.object({ kind: z.literal('browser-snapshot'), savesFile: z.boolean() }).strict(),
  z.object({ kind: z.literal('browser-save-assets') }).strict(),
  z.object({ kind: z.literal('browser-workspace'), action: z.enum(Object.keys(workspaceBrowserActions) as WorkspaceBrowserAction[]),
    origin: browserOrigin.optional(), elementLabel: z.string().min(1).max(128).optional() }).strict(),
  z.object({ kind: z.literal('dingtalk-message'), targetType: z.enum(['person', 'group']),
    target: z.string().min(1).max(240).regex(/^[^\p{Cc}\p{Bidi_Control}]+$/u),
    body: z.string().min(1).max(64000) }).strict(),
  z.object({ kind: z.literal('mail-send'), from: mailAddressSchema, to: z.array(mailAddressSchema).min(1).max(20),
    cc: z.array(mailAddressSchema).max(20).optional(), subject: z.string().max(300).optional(),
    attachments: z.array(z.object({ filename: mailAttachmentNameSchema, size: z.number().int().min(0).max(MAIL_ATTACHMENT_MAX_BYTES) }).strict()).min(1).max(MAIL_ATTACHMENT_MAX_COUNT).optional(),
    body: z.string().min(1).max(64000) }).strict(),
  z.object({ kind: z.literal('database-write'), database: z.string().max(32),
    statement: z.string().min(1).max(64000) }).strict(),
])
export type ToolApprovalSummary = z.infer<typeof toolApprovalSummarySchema>

export function toolApprovalSummaryMessage(request: Pick<ToolAuthorizationRequest, 'toolName' | 'registeredTool' | 'summary'>): string | undefined {
  if (request.registeredTool !== true) return undefined
  const parsed = toolApprovalSummarySchema.safeParse(request.summary)
  if (!parsed.success) return undefined
  const { toolName } = request
  const summary = parsed.data
  switch (summary.kind) {
    case 'office': {
      if (toolName !== OFFICE_TOOL_NAME) return undefined
      const files = summary.files.map(name => `「${name}」`).join('、') + (summary.additionalFiles ? '等文件' : '')
      if (summary.operation === 'import-doc') return `允许用本机 Microsoft Word 打开旧版 Word 文件并创建编辑副本 ${files}？仅在信任文件来源时允许。原文件不会被覆盖。`
      if (summary.operation === 'export-doc') return `允许用本机 Microsoft Word 生成 Word 97–2003 文件 ${files}？原文件不会被覆盖。`
      if (summary.operation === 'write') return `允许 OfficeCLI 写入 ${files}？如果目标文件已存在，原有内容可能被覆盖。`
      return `允许 OfficeCLI ${summary.operation === 'batch' ? '批量修改' : '修改'} ${files}？更改将写入所列目标。`
    }
    case 'browser-navigate':
      if (toolName === 'mcp__playwright__browser_navigate' && summary.origin) return `允许打开网页？目标站点：${summary.origin}`
      break
    case 'browser-snapshot':
      if (toolName === 'mcp__playwright__browser_snapshot') {
        return summary.savesFile ? '允许读取当前网页内容并将快照保存为文件？' : '允许读取当前网页内容？'
      }
      break
    case 'browser-click':
      if (toolName === 'mcp__playwright__browser_click') return '允许点击网页元素？此操作可能触发网页提交或其他操作。'
      break
    case 'browser-save-assets':
      if (toolName === 'mcp__playwright__browser_save_assets') return '允许将当前网页已加载的素材保存到本对话的成果目录？'
      break
    case 'browser-workspace':
      if (toolName === `mcp__playwright__browser_${summary.action}`) {
        const destination = summary.origin ? `\n站点：${summary.origin}` : ''
        const label = summary.elementLabel ? `\n网页上的目标：${summary.elementLabel}` : ''
        return `允许${workspaceBrowserActions[summary.action]}？${destination}${label}`
      }
      break
    case 'dingtalk-message':
      if (toolName === 'dingtalk_execute') return `发送钉钉消息？\n${summary.targetType === 'person' ? '收件人' : '目标群'}：${summary.target}\n\n正文：\n${summary.body}`
      break
    case 'mail-send':
      if (toolName === MAIL_ASSISTANT_TOOL) {
        const cc = summary.cc?.length ? `\n抄送：${summary.cc.join('、')}` : ''
        const subject = summary.subject === undefined ? '' : `\n主题：${summary.subject}`
        const attachments = summary.attachments?.length ? `\n附件（${summary.attachments.length} 个）：\n${summary.attachments.map(file => `「${file.filename}」（${file.size} 字节）`).join('\n')}` : ''
        return `${summary.subject === undefined ? '回复邮件？' : '发送邮件？'}\n发件人：${summary.from}\n收件人：${summary.to.join('、')}${cc}${subject}${attachments}\n\n正文：\n${summary.body}`
      }
      break
    case 'database-write':
      if (toolName === 'database_execute') return `允许在 ${summary.database} 数据库执行以下 SQL？\n\n${summary.statement}`
      break
  }
}

export const BROWSER_HANDOFF_TIMEOUT_MS = 180_000

export function isBrowserHandoffRequest(request: { toolName: string; input: unknown }): boolean {
  return request.toolName === 'mcp__playwright__browser_set_mode'
    && typeof request.input === 'object' && request.input !== null && !Array.isArray(request.input)
    && 'operation' in request.input && request.input.operation === 'manual-handoff'
}

export function isEmbeddedBrowserHandoff(request: { toolName: string; input: unknown }): boolean {
  return isBrowserHandoffRequest(request) && typeof request.input === 'object' && request.input !== null
    && 'embedded' in request.input && request.input.embedded === true
}

export function isDetectedBrowserHandoff(request: { toolName: string; input: unknown }): boolean {
  return isBrowserHandoffRequest(request) && typeof request.input === 'object' && request.input !== null
    && 'autoDetect' in request.input && request.input.autoDetect === true
}

export function removeResolvedBrowserHandoff(requests: ToolAuthorizationRequest[], event: TaskExecutionEvent): ToolAuthorizationRequest[] {
  const { data } = event
  if (event.type !== 'approval_resolved' || !data || typeof data !== 'object' || !('requestId' in data) || typeof data.requestId !== 'string') return requests
  const index = requests.findIndex(request => (isDetectedBrowserHandoff(request) || isEmbeddedBrowserHandoff(request) ||
    request.summary?.kind === 'browser-workspace') && request.requestId === data.requestId &&
    request.runId === event.runId && request.taskId === event.taskId)
  return index < 0 ? requests : requests.filter((_, position) => position !== index)
}

export function removeResolvedNativeFixtureApproval(requests: ToolAuthorizationRequest[], event: TaskExecutionEvent): ToolAuthorizationRequest[] {
  const { data } = event
  if (event.type !== 'approval_resolved' || !data || typeof data !== 'object' || !('requestId' in data) || typeof data.requestId !== 'string') return requests
  return requests.filter(request => request.toolName !== NATIVE_FIXTURE_EXTERNAL_WRITE || request.requestId !== data.requestId ||
    request.runId !== event.runId || request.taskId !== event.taskId)
}

export function isMediaResubmissionRequest(request: { toolName: string; input: unknown }): boolean {
  if (!['media_generate_image', 'video_generate', 'video_from_image', 'video_from_video'].includes(request.toolName)
    || typeof request.input !== 'object' || request.input === null || Array.isArray(request.input)) return false
  const input = request.input as Record<string, unknown>
  return input.operation === 'confirm-new-generation' && Number.isSafeInteger(input.unconfirmedJobCount)
    && Number(input.unconfirmedJobCount) > 0
}

export function toolApprovalTimeoutMs(request: { toolName: string; input: unknown }): number {
  return isBrowserHandoffRequest(request) ? BROWSER_HANDOFF_TIMEOUT_MS : 60_000
}
