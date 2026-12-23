import { LOCAL_MEDIA_TOOL } from '../../shared/local-media-progress'
import { RUN_POWERSHELL_TOOL, RUN_PYTHON_TOOL } from '../../shared/python-tool'
import { CAD_BUILD_TOOL_NAME, OFFICE_TOOL_NAME } from '../../shared/tool-approval'
import { CREATE_SCHEDULED_TASK_TOOL } from '../../shared/scheduled-creation'
import type { WorkActivity, WorkStatus } from './types'

const TOOL_LABELS: Readonly<Record<string, string>> = {
  ls: '查看目录', find: '查找文件', grep: '搜索文件内容', read: '读取文件',
  bash: '执行命令', write: '写入文件', edit: '编辑文件',
  get_current_time: '查询当前时间',
  [CREATE_SCHEDULED_TASK_TOOL]: '创建定时任务',
  [RUN_PYTHON_TOOL]: '运行 Python 脚本', [RUN_POWERSHELL_TOOL]: '运行 PowerShell 脚本',
  [LOCAL_MEDIA_TOOL]: '处理本地媒体', [OFFICE_TOOL_NAME]: '处理办公文档', [CAD_BUILD_TOOL_NAME]: '处理 CAD 图纸',
  xlsx_file: '分析电子表格', spreadsheet_convert: '转换表格', pdf_export: '导出 PDF 文档',
  save_scheduled_text_deliverable: '保存定时任务文本成果',
  dingtalk_schema: '查看钉钉支持的操作', dingtalk_execute: '执行钉钉操作',
  qqmail_execute: '处理 QQ 邮件', feishu_execute: '执行飞书操作', wecom_execute: '执行企业微信操作',
}
const BROWSER_LABELS: Readonly<Record<string, string>> = {
  browser_navigate: '打开网页', browser_navigate_back: '返回上一页',
  browser_snapshot: '读取网页内容', browser_click: '点击网页元素',
  browser_read_public_pages: '并行读取公开网页',
  browser_type: '输入网页内容', browser_fill_form: '填写网页表单',
  browser_select_option: '选择网页选项', browser_press_key: '执行网页按键操作',
  browser_tabs: '管理浏览器标签页', browser_wait_for: '等待网页响应',
  browser_handle_dialog: '处理网页对话框', browser_close: '关闭浏览器',
  browser_set_mode: '切换浏览器显示',
  browser_take_screenshot: '截取网页画面', browser_evaluate: '执行网页操作',
  browser_visual_snapshot: '识别网页图表和图片数据',
  browser_click_sequence: '批量操作网页控件',
  browser_extract_batch: '并行读取网页区域',
  browser_collect_table: '翻页采集网页表格',
  browser_download: '保存网页文件',
}

export function workToolLabel(name: string): string | undefined {
  if (Object.hasOwn(TOOL_LABELS, name)) return TOOL_LABELS[name]
  if (!name.startsWith('mcp__playwright__')) return
  const operation = name.slice('mcp__playwright__'.length)
  return Object.hasOwn(BROWSER_LABELS, operation) ? BROWSER_LABELS[operation] : '操作浏览器'
}

/** 只改变用户界面的文案，不改写事件、后台日志或其他模块的活动投影。 */
export function processActivityLabel(activity: WorkActivity): string {
  const name = activity.toolName
  if (name) {
    return workToolLabel(name) ?? (name.startsWith('mcp__') ? '执行扩展操作' : '执行工具操作')
  }
  if (activity.text.startsWith('运行遇到问题：')) return '本轮处理遇到问题'
  return activity.text.replace(/^(?:开始执行|已完成)：/, '')
}

export function currentWorkOperation(status: WorkStatus, activities: readonly WorkActivity[], isActive = false, queuedAt: number | null = null): string {
  if (status === 'completed') return '本轮工作已完成'
  if (status === 'paused') return '工作已终止'
  if (status === 'failed') return '工作已中断'
  if (status === 'arranging') return isActive || queuedAt !== null ? '正在排队，请稍候' : '尚未开始'
  const waiting = activities.filter(activity => activity.state === 'waiting-user').at(-1)
  if (waiting) return `等待你的确认：${processActivityLabel(waiting)}`
  if (status === 'waiting-user') return '等待你的确认'
  const running = activities.filter(activity => activity.state === 'running' || activity.state === 'waiting-retry').at(-1)
  if (running) {
    const label = processActivityLabel(running)
    if (running.retry) return label
    return label.startsWith('正在') ? label : `正在${label}`
  }
  return '正在处理，请稍候'
}
