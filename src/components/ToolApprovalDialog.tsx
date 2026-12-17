import { useEffect, useRef } from 'react'
import { z } from 'zod'
import { useFeedback } from './feedback/FeedbackProvider'
import { approvalBrowserOrigin, CAD_BUILD_TOOL_NAME, isBrowserHandoffRequest, isDetectedBrowserHandoff, isFileWriteApproval, NATIVE_FIXTURE_EXTERNAL_WRITE, nativeFixtureExternalWriteSchema, OFFICE_TOOL_NAME, toolApprovalSummaryMessage, toolApprovalTimeoutMs } from '../shared/tool-approval'
import type { ToolAuthorizationRequest } from '../shared/types'
import { conversationScheduleApprovalSchema, CREATE_SCHEDULED_TASK_TOOL, formatScheduleLocalTime } from '../shared/scheduled-creation'
import type { FeedbackConfirmation } from '../shared/feedback-controller'
import { SCHEDULE_MANAGEMENT_TOOLS, SCHEDULE_READ_TOOLS } from '../shared/scheduled-management'
import { scheduleCronLabel, scheduleManagementApprovalMessage } from '../shared/schedule-approval-message'
import { describeScheduledDataRange } from '../shared/scheduled-data-range'
import { ORIGINAL_DOCUMENT_REPLACE_TOOL, RUN_PYTHON_TOOL } from '../shared/python-tool'
import { CONVERSATION_VIDEO_SUBMIT, CONVERSATION_VIDEO_UPLOAD } from '../shared/conversation-video-approval'
import { MEDIA_QUOTE_CONFIRMATION, mediaQuoteConfirmation, quotePrompt } from '../shared/media-quote-confirmation'

type ToolApprovalRequest = Pick<ToolAuthorizationRequest, 'toolName' | 'input' | 'registeredTool' | 'summary' | 'expiresAt'>
  & Partial<Pick<ToolAuthorizationRequest, 'requestId' | 'timestamp'>>
interface Props {
  request: ToolApprovalRequest | null
  onApprove: () => void
  onDeny: (reason?: string) => void
  onReviseScheduleTime?: () => void
}

const approvalPath = z.string().min(1).regex(/^[^\p{Cc}\p{Bidi_Control}]+$/u)
const fileSize = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER)
const saveFileApproval = z.object({ path: approvalPath, before: z.null().optional(), newFileBytes: fileSize.optional() }).strict()
const textFileApproval = z.object({ path: approvalPath, before: z.string().nullable(), after: z.string() }).strict()
const newBinaryFileApproval = z.object({ path: approvalPath, before: z.null(), newFileBytes: fileSize }).strict()
const replaceFileApproval = z.object({ path: approvalPath, backup: approvalPath, purpose: z.string().max(240), beforeBytes: fileSize, afterBytes: fileSize }).strict()
const formatFileSize = new Intl.NumberFormat('zh-CN', { style: 'unit', unit: 'byte' })

function fileWritePrompt(request: ToolApprovalRequest): Pick<FeedbackConfirmation, 'title' | 'message' | 'cancelLabel' | 'actionLabel' | 'review'> | undefined {
  const buttons = { cancelLabel: '拒绝', actionLabel: '仅允许本次' }
  if (request.toolName === 'file_save_as') {
    const { data } = saveFileApproval.safeParse(request.input)
    if (!data) return
    return { ...buttons, title: '允许保存到指定位置？', actionLabel: '保存到此处',
      message: `目标文件：\n${data.path}${data.newFileBytes === undefined ? '' : `\n\n文件大小：${formatFileSize.format(data.newFileBytes)}`}\n\n仅允许本次保存。` }
  }
  if (request.toolName === ORIGINAL_DOCUMENT_REPLACE_TOOL) {
    const { data } = replaceFileApproval.safeParse(request.input)
    if (!data) return
    return { ...buttons, title: '允许替换本地原件？', actionLabel: '备份并替换',
      message: `原件：\n${data.path}\n\n改动：${data.purpose}\n文件大小：${formatFileSize.format(data.beforeBytes)} → ${formatFileSize.format(data.afterBytes)}\n\n备份位置：\n${data.backup}\n\n仅批准本次替换。` }
  }
  const binary = newBinaryFileApproval.safeParse(request.input)
  if (binary.success) return { ...buttons, title: '允许新建文件？',
    message: `目标文件：\n${binary.data.path}\n\n文件大小：${formatFileSize.format(binary.data.newFileBytes)}\n\n仅允许本次写入。` }
  const { data } = textFileApproval.safeParse(request.input)
  if (!data) return
  return { ...buttons, title: data.before === null ? '允许新建文件？' : '允许修改文件？', message: '仅允许本次写入，不改变本轮访问权限。',
    review: { factsTitle: '文件位置', facts: [{ label: '目标文件', value: data.path }], detailsTitle: '查看改动',
      sections: [{ title: '修改前', text: data.before ?? '文件尚不存在' }, { title: '修改后', text: data.after }] } }
}

const mediaSeconds = z.number().min(0).max(86400)
const mediaOverlay = { name: z.string().max(400), position: z.enum(['top-left', 'top-right', 'bottom-left', 'bottom-right']), size: z.number().min(0.1).max(0.5) }
const mediaPlan = z.object({
  aspect: z.enum(['16:9', '9:16', '1:1']), resolution: z.literal([720, 1080]), durationSeconds: mediaSeconds,
  clips: z.array(z.object({ name: z.string().max(400), durationSeconds: mediaSeconds, start: mediaSeconds.optional(), end: mediaSeconds.optional(),
    crops: z.boolean(), rotation: z.literal([90, 180, 270]).optional(), volume: z.number().min(0).max(1).optional(),
    motion: z.enum(['still', 'zoom-in', 'pan-left', 'pan-right']).optional(), role: z.enum(['intro', 'outro']).optional(),
    speed: z.number().min(0.5).max(2).optional(), freeze: mediaSeconds.optional() })).min(1).max(8),
  transitions: z.array(mediaSeconds).max(7), fadeIn: mediaSeconds, fadeOut: mediaSeconds,
  music: z.object({ name: z.string().max(400), volume: z.number().min(0).max(1) }).optional(),
  narration: z.object({ name: z.string().max(400), atMs: z.number().int().min(0).max(3_600_000),
    durationSeconds: mediaSeconds, volume: z.number().min(0).max(1) }).optional(),
  watermark: z.object({ ...mediaOverlay, opacity: z.number().min(0.1).max(1) }).optional(),
  pip: z.object({ ...mediaOverlay, at: mediaSeconds, start: mediaSeconds, end: mediaSeconds }).optional(),
  audio: z.object({ denoise: z.boolean(), normalize: z.boolean(), duckMusic: z.boolean() }).optional(),
})
function compositionApproval(input: unknown): string | undefined {
  const parsed = mediaPlan.safeParse(input)
  if (!parsed.success) return undefined
  const { aspect, resolution, durationSeconds, clips, transitions, fadeIn, fadeOut, music, narration, watermark, pip, audio } = parsed.data
  const seconds = (n: number) => String(Number(n.toFixed(3)))
  const motion = { still: '静止', 'zoom-in': '推近', 'pan-left': '向左横移', 'pan-right': '向右横移' }
  const position = { 'top-left': '左上', 'top-right': '右上', 'bottom-left': '左下', 'bottom-right': '右下' }
  const lines = clips.map((clip, i) => {
    const timing = clip.start !== undefined && clip.end !== undefined ? `${seconds(clip.start)}–${seconds(clip.end)} 秒` : `${seconds(clip.durationSeconds)} 秒`
    const settings = [timing, clip.speed && `${seconds(clip.speed)} 倍速`, clip.freeze && `静音定格 ${seconds(clip.freeze)} 秒`,
      clip.motion && motion[clip.motion], clip.crops ? '裁切' : '完整显示',
      clip.rotation && `顺时针 ${clip.rotation}°`, clip.volume === 0 ? '无原声' : clip.volume !== undefined ? `原声 ${Math.round(clip.volume * 100)}%` : undefined]
    return `${i + 1}. ${clip.role === 'intro' ? '片头：' : clip.role === 'outro' ? '片尾：' : ''}${clip.name.slice(0, 100)}（${settings.filter(Boolean).join('，')}）${transitions[i] ? ` → 交叉淡化 ${seconds(transitions[i])} 秒` : ''}`
  })
  if (fadeIn || fadeOut) lines.push(`整片淡入 ${seconds(fadeIn)} 秒，淡出 ${seconds(fadeOut)} 秒`)
  if (music) lines.push(`配乐：${music.name.slice(0, 100)}（音量 ${Math.round(music.volume * 100)}%）`)
  if (narration) lines.push(`旁白：${narration.name.slice(0, 100)}（成片第 ${seconds(narration.atMs / 1000)} 秒开始，时长 ${seconds(narration.durationSeconds)} 秒，音量 ${Math.round(narration.volume * 100)}%）`)
  if (watermark) lines.push(`水印：${watermark.name.slice(0, 100)}（${position[watermark.position]}，尺寸上限 ${Math.round(watermark.size * 100)}%，不透明度 ${Math.round(watermark.opacity * 100)}%）`)
  if (pip) lines.push(`画中画：${pip.name.slice(0, 100)}（源片 ${seconds(pip.start)}–${seconds(pip.end)} 秒，成片第 ${seconds(pip.at)} 秒开始，${position[pip.position]}，尺寸上限 ${Math.round(pip.size * 100)}%，无原声）`)
  if (audio) {
    const effects = [audio.denoise && '原声降噪', audio.normalize && '响度统一（目标 −16 LUFS）', audio.duckMusic && (narration ? '原声或旁白活动时自动压低配乐' : '原声活动时自动压低配乐')].filter(Boolean)
    if (effects.length) lines.push(`声音：${effects.join('、')}`)
  }
  return `在本机合成并保存 MP4？${aspect}，${resolution}p，预计 ${seconds(durationSeconds)} 秒。原素材不会被覆盖。\n\n${lines.join('\n')}`
}
const messages: Readonly<Record<string, string>> = {
  bash: '允许员工在本机执行命令？此操作可能修改文件或访问系统资源。',
  [CAD_BUILD_TOOL_NAME]: '允许用当前系统账号运行生成的 CAD Python 脚本？脚本可以读取或修改该账号可访问的文件，也可以访问网络。',
  [RUN_PYTHON_TOOL]: '允许运行本次生成的 Python 代码？文件访问仍遵循本次任务权限。',
  write: '允许员工创建或覆盖文件？覆盖后原有内容可能无法恢复。',
  edit: '允许员工修改文件内容？',
  media_cancel_job: '允许请求平台取消图片任务？取消结果以平台返回为准，不代表退款。',
  local_media_process: '允许在本机处理所选素材并保存新文件？原素材不会被覆盖。',
  mcp__playwright__browser_navigate: '允许打开指定网页？',
  mcp__playwright__browser_navigate_back: '允许返回当前标签页的上一页？',
  mcp__playwright__browser_snapshot: '允许读取当前网页内容？',
  mcp__playwright__browser_click: '允许点击网页元素？此操作可能触发网页提交或其他操作。',
  mcp__playwright__browser_type: '允许在网页中输入内容？此操作可能提交输入。',
  mcp__playwright__browser_fill_form: '允许填写网页表单？',
  mcp__playwright__browser_select_option: '允许在网页中选择选项？',
  mcp__playwright__browser_press_key: '允许在网页中执行按键操作？此操作可能触发提交。',
  mcp__playwright__browser_tabs: '允许查看或管理浏览器标签页？',
  mcp__playwright__browser_wait_for: '允许等待网页状态变化？',
  mcp__playwright__browser_handle_dialog: '允许确认或取消网页对话框？',
  mcp__playwright__browser_close: '允许关闭浏览器页面？未保存的网页内容可能丢失。',
  mcp__playwright__browser_set_mode: '允许切换浏览器显示模式？',
  mcp__playwright__browser_take_screenshot: '允许截取当前网页并保存到本次工作成果？',
  mcp__playwright__browser_scroll: '允许滚动当前网页？',
  mcp__playwright__browser_extract: '允许提取当前网页的可见内容？',
  mcp__playwright__browser_save_assets: '允许将当前网页已加载的素材保存到本对话的成果目录？',
}

/** The main process owns the deadline; queueing never restarts its approval budget. */
export function ToolApprovalDialog({ request, onApprove, onDeny, onReviseScheduleTime }: Props) {
  const feedback = useFeedback()
  const lifetime = useRef<{ request: ToolApprovalRequest; token: object } | null>(null)
  const resolved = useRef<ToolApprovalRequest | null>(null)
  useEffect(() => {
    if (!request || resolved.current === request) return
    const token = {}
    lifetime.current = { request, token }
    let active = true
    const approval = new AbortController()
    const revision = feedback.getRevision()
    const deadline = request.expiresAt ?? (request.timestamp ?? Date.now()) + toolApprovalTimeoutMs(request)
    const remaining = deadline - Date.now()
    let settled = false
    let reviseScheduleTime = false
    const toolName = request.toolName
    const mediaQuote = toolName === MEDIA_QUOTE_CONFIRMATION
    const settle = (accepted: boolean, reason = 'user_response') => {
      if (settled || !active) return
      settled = true
      resolved.current = request
      if (accepted && !approval.signal.aborted && Date.now() < deadline && revision === feedback.getRevision()) {
        if (reviseScheduleTime && onReviseScheduleTime) onReviseScheduleTime()
        else onApprove()
      }
      else if (!mediaQuote || Date.now() < deadline) onDeny(mediaQuote ? reason : undefined)
    }

    const input = z.record(z.string(), z.unknown()).safeParse(request.input)
    const browserHandoff = isBrowserHandoffRequest(request)
    const detectedHandoff = isDetectedBrowserHandoff(request)
    // Generation is authorized and quoted by the host. Stale renderer requests cannot authorize it.
    const hostOnly = ['media_generate_image', 'video_generate', 'video_from_image', 'video_from_video'].includes(toolName)
    if (!Number.isFinite(deadline) || remaining <= 0 || hostOnly) {
      if (!detectedHandoff && !mediaQuote) settle(false)
      return
    }
    const quote = mediaQuote ? mediaQuoteConfirmation.safeParse(request.input) : undefined
    if (quote && (!quote.success || !request.registeredTool || request.expiresAt === undefined)) { settle(false, 'invalid_request'); return }
    const mediaPrompt = quote?.success ? quotePrompt(quote.data) : undefined
    const fileWrite = isFileWriteApproval(toolName)
    const filePrompt = fileWrite ? fileWritePrompt(request) : undefined
    if (fileWrite && !filePrompt) { settle(false); return }
    const name = toolName === OFFICE_TOOL_NAME ? 'OfficeCLI' : /^[\w.-]{1,128}$/.test(toolName) ? toolName : undefined
    let message = Object.hasOwn(messages, toolName) ? messages[toolName] : request.registeredTool === true
      ? name ? `允许本次使用 ${name}？` : '允许本次使用该工具？'
      : `员工请求执行未知工具“${toolName}”，风险无法确认，建议拒绝。是否仍允许？`
    const externalWrite = toolName === NATIVE_FIXTURE_EXTERNAL_WRITE
    let fixtureWorkspace = false
    if (externalWrite) {
      const parsed = nativeFixtureExternalWriteSchema.safeParse(request.input)
      if (!request.registeredTool || !parsed.success) { settle(false); return }
      fixtureWorkspace = parsed.data.location === 'workspace'
      message = `替换文件：\n${parsed.data.target}\n\n仅批准本次替换此文件，不扩大脚本的文件访问权限。`
    }
    if (toolName === CONVERSATION_VIDEO_UPLOAD || toolName === CONVERSATION_VIDEO_SUBMIT) { settle(false); return }
    if (request.toolName === RUN_PYTHON_TOOL && input.success && typeof input.data.purpose === 'string') {
      if (input.data.resumeExport === true) message = '允许恢复本次 Python 结果的保存或登记？不会重新运行脚本。'
      message += `\n\n用途：${input.data.purpose.slice(0, 240)}`
      const sources = Array.isArray(input.data.inputScope) ? input.data.inputScope.filter(path => typeof path === 'string') : []
      if (sources.length) message += `\n读取：${sources.slice(0, 4).map(path => path.slice(0, 200)).join('、')}${sources.length > 4 ? ` 等 ${sources.length} 项` : ''}`
      if (typeof input.data.outputScope === 'string') message += `\n保存到：${input.data.outputScope.slice(0, 240)}`
    }
    if (request.toolName === 'mcp__playwright__browser_navigate' && input.success) {
      const destination = approvalBrowserOrigin(input.data.url)
      if (destination) message = `允许打开网页？目标站点：${destination}`
    }
    if (request.toolName === 'mcp__playwright__browser_snapshot' && input.success && typeof input.data.filename === 'string') {
      message = '允许读取当前网页内容并将快照保存为文件？'
    }
    const scheduling = request.toolName === CREATE_SCHEDULED_TASK_TOOL
    let review: FeedbackConfirmation['review']
    let scheduleTitle: string | undefined
    if (scheduling) {
      const schedule = conversationScheduleApprovalSchema.safeParse(request.input)
      if (!schedule.success) { settle(false); return }
      const { title, goal, firstRunAt, timezone, recurrence, executor, clientImages, delivery, fullFileAccess, dataRange } = schedule.data
      scheduleTitle = title
      const separator = '\n\nDeliverables:\n'
      const split = goal.lastIndexOf(separator)
      const sections = [{ title: '任务要求', text: split === -1 ? goal : goal.slice(0, split) }]
      if (split !== -1) sections.push({ title: '交付成果', text: goal.slice(split + separator.length) })
      review = {
        factsTitle: '执行安排', detailsTitle: '完整执行说明', sections,
        facts: [
          { label: recurrence ? '预计首次执行' : '计划执行时间', value: formatScheduleLocalTime(firstRunAt, timezone) },
          { label: '重复规则', value: recurrence ? scheduleCronLabel(recurrence) : '仅执行一次' },
          { label: '时区', value: timezone === 'Asia/Shanghai' ? '北京时间（UTC+8）' : timezone },
          ...(dataRange ? [{ label: '数据范围', value: describeScheduledDataRange(dataRange) }] : []),
          ...(executor ? [{ label: '执行方式', value: executor }] : []),
          ...(fullFileAccess ? [{ label: '文件权限', value: '完全访问（每次运行均可读写工作区外受支持的本机文件）' }] : []),
          ...(delivery ? [{ label: '投递', value: delivery }] : []),
          ...(clientImages ? [{ label: '客户端图片交付', value: `生图 ${clientImages.generate} 张，参考图编辑 ${clientImages.edit} 张` }] : []),
        ],
      }
    }
    const managingSchedule = SCHEDULE_MANAGEMENT_TOOLS.some(name => name === toolName) && !SCHEDULE_READ_TOOLS.has(toolName)
    const scheduleAction = managingSchedule ? scheduleManagementApprovalMessage(toolName, request.input) : undefined
    if (managingSchedule && !scheduleAction) { settle(false); return }
    if (scheduleAction) message = scheduleAction.message
    if (request.toolName === 'local_media_process' && input.success) {
      const labels = { trim: '裁剪', join: '拼接', compose: '合成视频', extract_audio: '提取音频', transcode: '转码',
        batch_transcode: '批量转码', frame: '提取视频帧', thumbnail_grid: '生成缩略图网格', gif: '导出 GIF', subtitle: '识别字幕' }
      const operation = z.custom<keyof typeof labels>(value => typeof value === 'string' && Object.hasOwn(labels, value)).safeParse(input.data.operation)
      const files = z.array(z.string()).max(8).safeParse(input.data.files)
      if (!operation.success) { settle(false); return }
      if (operation.data === 'compose') {
        const summary = compositionApproval(input.data.plan)
        if (!summary) { settle(false); return }
        message = summary
      } else if (operation.data === 'subtitle' && files.success && files.data.length === 1) {
        message = `允许在本机识别「${files.data[0].slice(0, 100)}」的语音并保存 SRT 字幕？不会上传素材或改动原文件。`
      } else if (files.success) {
        const names = files.data.map(name => name.slice(0, 100)).join('、')
        const size = operation.data === 'transcode' || operation.data === 'batch_transcode'
          ? z.number().int().positive().max(1024 ** 3).safeParse(input.data.maxBytes).data : undefined
        const format = operation.data === 'extract_audio' ? z.enum(['m4a', 'mp3', 'wav']).safeParse(input.data.format).data : undefined
        const details = size ? `（每个成品上限 ${size.toLocaleString('zh-CN')} 字节）` : format ? `为 ${format.toUpperCase()}` : ''
        message = `允许在本机${labels[operation.data]}「${names}」${details}并保存新文件？原素材不会被覆盖。`
      }
    }
    const officeCommand = input.success && request.toolName === OFFICE_TOOL_NAME ? input.data.command : null
    if (Array.isArray(officeCommand) && officeCommand[0] === 'import-doc') message = '允许用本机 Microsoft Word 打开这个旧版 Word 文件并创建编辑副本？仅在信任文件来源时允许。原文件不会被覆盖。'
    if (Array.isArray(officeCommand) && officeCommand[0] === 'export-doc') message = '允许用本机 Microsoft Word 生成一个新的 Word 97–2003 文件？原文件不会被覆盖。'
    const summaryMessage = toolApprovalSummaryMessage(request)
    const workspaceBrowser = request.summary?.kind === 'browser-workspace'
    if (workspaceBrowser && !summaryMessage) { settle(false); return }
    message = summaryMessage ?? message
    if (browserHandoff) message = '浏览器窗口已打开，请完成登录、扫码或验证，再点击“已完成，继续”。员工将在原页面继续操作。请在 3 分钟内完成；取消或超时会关闭此浏览器会话。'
    if (detectedHandoff) message = '请在浏览器中完成登录或验证。检测到完成后会自动继续；若未自动继续，可点击“已完成，继续”。本轮读取接管后同一标签页、同一站点的网页快照无需再确认，不包括保存文件或提交操作。请在 3 分钟内完成。'
    if (input.success && ['bash', 'write', 'edit'].includes(request.toolName)) {
      const target = request.toolName === 'bash' ? input.data.command : input.data.path
      if (typeof target === 'string') message += ` ${request.toolName === 'bash' ? '命令' : '文件'}：${target}`
      else if (target && typeof target === 'object') message += ` 命令：${JSON.stringify(target)}`
    }
    const timer = window.setTimeout(() => {
      if (detectedHandoff || workspaceBrowser || mediaQuote) settled = true // The host owns expiry for these requests.
      approval.abort()
      settle(false)
    }, remaining)
    const sendDingTalk = request.toolName === 'dingtalk_execute' && request.summary?.kind === 'dingtalk-message' && summaryMessage !== undefined
    void feedback.ask({
      key: `approval:${request.requestId ?? request.timestamp ?? deadline}`,
      message: scheduleTitle ?? message,
      ...(externalWrite ? { title: fixtureWorkspace ? '允许替换工作区内的文件？' : '允许替换工作区外的文件？', cancelLabel: '拒绝' } : {}),
      ...(review ? { title: '创建并启用定时任务？', review } : {}),
      actionLabel: externalWrite ? '仅允许本次' : sendDingTalk ? '发送消息' : scheduling ? '创建并启用' : scheduleAction?.label ?? (browserHandoff ? '已完成，继续' : '允许'),
      ...filePrompt,
      ...mediaPrompt,
      ...(scheduling && onReviseScheduleTime ? { alternate: { label: '修改时间', busyLabel: '修改时间', onConfirm: async () => {
        reviseScheduleTime = true
        return { success: true }
      } } } : {}),
      signal: approval.signal,
    }).then(settle)
    return () => {
      active = false
      window.clearTimeout(timer)
      approval.abort()
      if (detectedHandoff || workspaceBrowser || externalWrite || fileWrite || mediaPrompt) return // A resolved host request is removed by the app, not denied again.
      // StrictMode replays the same request's effect; only a real departure denies it.
      queueMicrotask(() => {
        if (!settled && (lifetime.current?.token === token || lifetime.current?.request !== request)) {
          settled = true
          resolved.current = request
          onDeny()
        }
      })
    }
  }, [request, feedback, onApprove, onDeny, onReviseScheduleTime])
  return null
}
