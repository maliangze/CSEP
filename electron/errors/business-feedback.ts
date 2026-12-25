import { attachmentImportLimits } from '../../src/shared/attachment-contracts'
import type { z } from 'zod'
import { MAX_MEDIA_REFERENCES, MAX_REFERENCE_IMAGE_IMPORT_COUNT, mediaReferenceMessage, type MediaReferenceIssue } from '../../src/shared/media-references'
import { MEDIA_REPLAY_BLOCKED, MEDIA_RETRY_READ_FAILED } from '../../src/shared/media-retry'

const messages = {
  'media-replay-blocked': MEDIA_REPLAY_BLOCKED,
  'media-retry-state-unavailable': MEDIA_RETRY_READ_FAILED,
  'queue-stop-changed': '等待处理的消息已变化，请重新发起终止并确认最新范围。',
  'queue-entry-unavailable': '这条待发消息已开始处理或已移除，队列已更新。',
  'queue-entry-already-started': '这条消息已经开始执行，无法修改。',
  'queue-entry-already-finished': '这条消息已执行完成，无法删除。',
  'queue-entry-not-editable': '这条消息不支持编辑。',
  'queue-entry-empty': '待发消息内容不能为空。',
  'scripts-stop-unconfirmed': '尚未确认脚本是否已停止，工作记录已保留。请先检查脚本运行状态。',
  'wechat-retry-unsupported': '微信会话不能从桌面重试，请在微信中发送新消息。',
  'scheduled-retry-unsupported': '定时任务不能直接重跑，请先核查本次已有成果和操作。',
  'scheduled-send-unsupported': '定时执行记录不能追加对话，请在定时任务中处理。',
  'scheduled-switch-unsupported': '定时执行不能中途更换伙伴，请修改任务配置。',
  'wechat-send-unsupported': '微信会话只接收已绑定的微信消息。',
  'full-access-required': '此操作需要完全访问权限，请检查当前会话的工作权限。',
  'replacement-state-changed': '待补员节点状态已变化，请刷新后重试。',
  'reply-question-changed': '补充回复对应的问题已变化，请刷新后重新回答。',
  'no-retryable-node': '没有可重试的失败节点；等待补充规格的节点需要先提交回复。',
  'approved-employee-ambiguous': '工作步骤有多个已批准的伙伴，无法确定执行人，请检查伙伴分配。',
  'approved-employee-unavailable': '已批准的伙伴当前不可用，请刷新授权后重试；不会自动改派其他伙伴。',
  'work-input-empty': '请先添加文字或附件。',
  'media-directory-unwritable': '所选目录不可写或不可用，请选择其他本地文件夹。',
  'media-directory-unavailable': '音视频临时目录不可用，请在设置中更改位置后重试。',
  'attachment-single-limit': '请选择一个文件。',
  'attachment-import-limit': `每次最多导入 ${attachmentImportLimits.maxImportFiles} 个附件，请减少本次添加的数量。`,
  'reference-import-limit': `每次最多导入 ${MAX_REFERENCE_IMAGE_IMPORT_COUNT} 张参考图，请减少选择的图片数量。`,
  'reference-selection-limit': `最多选择 ${MAX_MEDIA_REFERENCES} 张参考图，请减少选择数量。`,
  'reference-selection-duplicate': '参考图不能重复选择，请移除重复图片。',
  'reference-import-unavailable': '当前无法导入视频参考图，请查看当前工作和视频模型是否支持参考图。',
  'image-reference-requires-edit': '文生图不能携带参考图；使用参考图时请选择图片编辑。',
  'image-edit-reference-required': '图片编辑需要参考图，请先添加图片。',
  'image-operation-unavailable': '当前图片配置不支持所选操作，请刷新模型能力后重新选择。',
  'media-submit-in-progress': '生成任务正在提交，请勿重复操作。',
  'image-redo-unconfirmed': '尚未确认原图片任务是否提交，请查看原任务，勿重复提交。',
  'image-redo-running': '原图片任务尚未结束，请查看任务进度，等待处理完成后再重做。',
  'video-submission-unconfirmed': '本轮视频提交结果尚未确认，请查看原任务，勿重复提交。',
  'video-prompt-too-long': '视频创作提示过长，请缩短正文，为自动添加的模式说明留出空间。',
  'video-reference-upload-busy': '参考视频正在上传，请等待上传完成。',
  'video-reference-upload-other-profile': '参考视频正在上传到另一模型配置，请等待上传完成。',
  'video-reference-in-use': '参考视频正在使用，请等待当前操作完成。',
  'video-reference-missing': '所选参考视频不可用，请重新导入。',
  'video-reference-source-missing': '找不到所选参考视频，请确认文件仍存在后重新选择。',
  'video-reference-empty': '所选参考视频是空文件，请更换文件。',
  'video-reference-not-regular': '所选参考视频不是可导入的普通文件，请选择原始视频文件。',
  'video-reference-invalid-file': '请选择有效的 MP4 或 MOV 视频，文件扩展名必须与内容一致。',
  'video-reference-source-changed': '参考视频与已登记的素材不一致，请重新添加原始文件。',
  'video-reference-task-limit': '本对话参考视频已达上限，请移除不再需要的视频后导入。',
  'video-reference-format': '参考视频格式不受当前模型支持，请选择兼容的视频。',
  'video-preview-format': '此视频格式暂不支持本地预览，请导出原件后使用兼容的播放器打开。',
  'video-preview-size': '视频文件超过本地预览上限，请导出原件后使用本地播放器打开。',
  'video-preview-unavailable': '当前无法打开本地视频预览，请导出原件后使用本地播放器打开。',
  'media-quote-expired-before-submit': '本次报价已过期，生成任务尚未提交，请重新获取报价。',
  'image-redo-unavailable': '原图片任务已变化或当前不能重做，请先查看原任务。',
  'image-local-concurrency-limit': '当前图片任务已达到并发上限，请等待部分任务完成。',
  'preview-output-unavailable': '此文件不在当前工作产出中，或暂不支持预览。',
  'preview-format-unsupported': '当前格式暂不支持预览，请打开原文件查看。',
  'preview-output-unreadable': '产出文件暂不可读取，请确认文件仍保存在原位置。',
  'preview-output-changed': '产出文件已更新，请重新打开预览。',
  'preview-delivery-pending': '当前节点尚无可预览文档，请等待交付完成。',
  'preview-delivery-unreadable': '已验收文件的原交付版本缺失、被修改或无法读取，请检查原文件。',
  'preview-delivery-changed': '文档交付版本已更新，请重新打开预览。',
  'preview-word-copy-unavailable': '当前 Word 文件暂不能另存。',
} as const

const videoParameterLabels = { durationSeconds: '时长', aspectRatio: '宽高比', resolution: '分辨率',
  frameRate: '帧率', outputFormat: '输出格式', audio: '音频设置' } as const

export type BusinessFeedback = { reason: keyof typeof messages }
  | { reason: 'attachment-capacity'; existing: number }
  | { reason: 'image-prompt-too-long' | 'image-count-limit'; limit: number }
  | { reason: 'media-reference-invalid'; issue: MediaReferenceIssue }
  | { reason: 'video-reference-count' | 'video-image-reference-count'; min: number; max: number }
  | { reason: 'video-reference-size'; limit: number }
  | { reason: 'video-parameter-unsupported'; field: keyof typeof videoParameterLabels }

export function imageInputFeedback(issues: z.ZodError['issues'], nested = false): BusinessFeedback | undefined {
  for (const issue of issues) {
    if (nested && issue.path[0] !== 'input' || issue.path.length !== (nested ? 2 : 1)) continue
    const field = issue.path.at(-1)
    if (field === 'creativeBrief' && issue.code === 'too_big' && issue.origin === 'string') {
      return { reason: 'image-prompt-too-long', limit: Number(issue.maximum) }
    }
    if (field !== 'localAssetIds') continue
    if (issue.code === 'custom' && issue.params?.reason === 'reference-selection-duplicate') return { reason: 'reference-selection-duplicate' }
    if (issue.code === 'too_big' && issue.origin === 'array') return { reason: 'media-reference-invalid', issue: { reason: 'count', max: Number(issue.maximum) } }
  }
}

export function businessFeedbackMessage(feedback: BusinessFeedback): string | undefined {
  if (feedback.reason === 'attachment-capacity') {
    const remaining = attachmentImportLimits.maxFiles - feedback.existing
    return remaining > 0 ? `已添加 ${feedback.existing} 个附件，本次最多还可添加 ${remaining} 个。请减少选择数量后重试。`
      : `已达到 ${attachmentImportLimits.maxFiles} 个附件的上限，请先移除部分附件。`
  }
  if (feedback.reason === 'media-reference-invalid') return mediaReferenceMessage(feedback.issue) ?? undefined
  if (feedback.reason === 'video-reference-count' || feedback.reason === 'video-image-reference-count') {
    const { min, max } = feedback
    if (!Number.isSafeInteger(min) || !Number.isSafeInteger(max) || min < 0 || max < min) return undefined
    const target = feedback.reason === 'video-reference-count' ? '个参考视频' : '张参考图'
    if (max === 0) return '当前视频模型不支持添加此类参考素材，请移除后再试。'
    const count = min === max ? String(max) : min === 0 ? '最多 ' + max : min + ' 至 ' + max
    return '当前视频模型每次支持 ' + count + ' ' + target + '，请调整选择数量。'
  }
  if (feedback.reason === 'video-parameter-unsupported') {
    return '当前视频模型不支持所选' + videoParameterLabels[feedback.field] + '，请调整后再试。'
  }
  if (feedback.reason === 'video-reference-size') {
    const limit = feedback.limit
    if (!Number.isSafeInteger(limit) || limit < 0) return undefined
    if (limit === 0) return '当前视频模型不支持导入参考视频，请选择支持参考视频的模型。'
    const mib = 1024 * 1024
    const size = limit % mib === 0 ? limit / mib + ' MiB' : limit + ' 字节'
    return '单个参考视频不能超过 ' + size + '，请选择较小的文件。'
  }
  if ('limit' in feedback && (feedback.reason === 'image-prompt-too-long' || feedback.reason === 'image-count-limit')) {
    if (!Number.isSafeInteger(feedback.limit) || feedback.limit <= 0) return undefined
    return feedback.reason === 'image-prompt-too-long'
      ? `图片创作提示过长，请将正文缩短至 ${feedback.limit} 字符以内。`
      : `当前图片配置最多生成 ${feedback.limit} 张，请减少生成数量。`
  }
  return Object.hasOwn(messages, feedback.reason) ? messages[feedback.reason as keyof typeof messages] : undefined
}
