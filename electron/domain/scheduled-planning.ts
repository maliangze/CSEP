import { z } from 'zod'
import { connectorIdSchema } from '../../src/shared/connectors'
import type { ScheduleInput, ScheduledConnectorCatalog } from '../../src/shared/scheduled-tasks'
import { planningFieldFailure } from '../errors/planning-diagnostics'

export function scheduledPlanningContext(input: Pick<ScheduleInput, 'timezone'>, catalog?: ScheduledConnectorCatalog) {
  // The validated trigger stays in ScheduleInput; the work plan survives rescheduling.
  const remoteTools = catalog?.connectors.flatMap(entry => entry.authorization?.remote && entry.remoteToolNames
    ? [{ connectorId: entry.id, names: [...entry.remoteToolNames] }] : [])
  return { managedBy: 'client', triggerConfigured: true, timezone: input.timezone, executionPhase: 'after-trigger',
    ...(remoteTools?.length ? { remoteTools } : {}) } as const
}

export type ScheduledPlanningContext = ReturnType<typeof scheduledPlanningContext>

export const scheduledOccurrenceRule = `每次定时触发是一次独立业务执行。同一轮内已经提交成功或提交结果不明的操作不得重复提交（包括本轮中断后恢复）。除非用户原始任务要求明确规定跨轮比较、去重、增量处理或历史业务时间条件，否则不要在计划或执行中增加上轮发送记录、首次启用时间等前置条件，不因缺少历史记录或过去轮次发送结果不明而停止本轮操作。计划自行增加的这类条件以用户原始要求为准。保留用户明确指定的业务条件；必要条件无法确认时如实报告。`

export const scheduledTriggerPlanningRules = `这是客户端托管的定时任务。scheduledContext 是宿主提供的已校验调度上下文；触发时间、时区和重复周期由客户端管理。计划只描述触发后要完成的业务工作。
${scheduledOccurrenceRule}
- 工作目标未重复写明触发时间不代表时间缺失。不要追问或推算触发时间，不把触发日期写入执行指令，也不要求员工自行等待、设置倒计时、创建定时任务或重复调度。
- 调度时间与业务时间分开。保留用户明确要求的业务日期、统计区间和额外业务时间条件，不把这些条件视作已由调度器满足。
- 员工技能目录只是能力的一部分。结合职责、专业技能和模型通用能力判断员工能否完成业务，不把调度能力或相应连接器的专属技能当成员工匹配的前提。不能因此忽略真正必需的专业能力、员工授权或模型授权。
- 启用或实际执行时核验外部连接器的授权、可用性和业务对象；尚未核验不能成为不生成计划的理由。把必要的核验、停止条件和如实汇报写入执行指令，不猜选对象、不扩大权限、不把未执行当作完成。
- 实际使用连接器时，在计划顶层 requiredConnectors 填写所需连接器 ID 数组（${connectorIdSchema.options.join('、')}），即使具体工具待核验也要声明已确定的渠道。仅写教程、引用或整理本地材料时省略。声明不授予权限，不能替代 completionRequirements。
- 用户明确要求外部操作时，把实际操作保留在节点中，不改成拟稿、模拟、文件交付或任务完成后的独立操作。发送消息时保留渠道、收件人和正文，按实际工具结果汇报；本轮结果不明确时不重复发送。`

export const scheduledPlanningBlockReason = z.enum([
  'MISSING_TRIGGER_TIME', 'SCHEDULER_CAPABILITY_REQUIRED', 'EXTERNAL_AUTH_UNVERIFIED',
  'EMPLOYEE_CAPABILITY_MISSING', 'BUSINESS_INPUT_MISSING', 'NO_AUTHORIZED_EMPLOYEE',
])

export const scheduledPlanningGaps = z.array(z.strictObject({
  kind: z.enum(['business-input', 'professional-capability', 'client-trigger', 'external-access']),
  source: z.string().trim().min(1).max(500),
  missing: z.string().trim().min(1).max(500),
})).min(1).max(16)

const gapRule = `业务阻断必须逐项填写 gaps=[{kind,source,missing}]。source 连续原文摘录 userGoal 中对应的业务要求；missing 写明具体缺少的内容，不是整段理由。必要业务输入缺失用 BUSINESS_INPUT_MISSING，kind 为 business-input；专业能力不足用 EMPLOYEE_CAPABILITY_MISSING，kind 为 professional-capability，missing 必须是该步骤 requiredCapabilities 中的原值。`

export const scheduledArrangementBlockRules = `定时编排的 unresolvedSteps 每项必须填写 reasonCode（${scheduledPlanningBlockReason.options.join('、')}）和具体 reason。保留真实的未解决业务步骤，不得删减目标或虚构能力以生成计划。
${gapRule} 有多个原因时分别列出，不得把客户端触发或等待（client-trigger）、外部连接与授权核验（external-access）归入专业能力或业务输入。剔除这些非业务条件后仍有真实缺口才保留阻断，否则生成触发后的业务节点。
当前调度已配置，MISSING_TRIGGER_TIME、SCHEDULER_CAPABILITY_REQUIRED、EXTERNAL_AUTH_UNVERIFIED 都不是本轮可接受的阻断原因。确实无授权员工可用时才用 NO_AUTHORIZED_EMPLOYEE。`

const repairableBlockReasons: Partial<Record<z.infer<typeof scheduledPlanningBlockReason>, string>> = {
  MISSING_TRIGGER_TIME: '触发时间已配置，由客户端负责。规划触发后的业务工作，不要补写触发时间。',
  SCHEDULER_CAPABILITY_REQUIRED: '定时触发不是员工职责。按必要业务能力重新匹配，不安排员工等待或创建调度。',
  EXTERNAL_AUTH_UNVERIFIED: '尚未核验的外部授权不阻断规划。保留实际操作，把授权和对象检查写入执行指令。',
}

// Scheduled planning runs after the client trigger. A cropped quote need not
// include the timing clause; check the requested field against the whole goal.
const triggerOnly = /^(?:请)?(?:在|按|于|到)?(?:指定|设定|预定|约定|计划|配置|预设)的?(?:时间点?|时刻)$|^(?:定时|按时|到点|到时|触发后)$/u
const triggerRequirement = /^(?:(?:具体|准确|实际|明确)?的?(?:任务|消息)?(?:发送|执行|触发|调度|运行)的?(?:时间点?|时刻|日期|时分秒?)|(?:定时|按时|到点)(?:发送|执行|触发|调度|运行)(?:能力|技能)?)$/u

function isClientTriggerGap(goal: string, source: string, missing: string): boolean {
  if (triggerOnly.test(source.replace(/\s+/gu, ''))) return true
  const field = missing.replace(/\s+/gu, '')
  if (!triggerRequirement.test(field)) return false
  // A timestamp being researched or a trigger being designed is business data.
  const businessContext = /历史|已发送|已执行|日志|记录中|查明|统计|分析|设计|开发|调试|电路|另行指定|额外指定/u
  return !goal.split(/[。；！？;!?\n]/u).some(sentence => sentence.includes(source) && businessContext.test(sentence) &&
    (sentence.includes(field.replace(/^(?:具体|准确|实际|明确)的?/u, '')) || /历史|已发送|已执行/u.test(sentence)))
}

export function validateScheduledPlanningBlockReason(item: Record<string, unknown>, index: number,
  context: { goal: string; hasEmployees: boolean }, requiredCapabilities: readonly string[]): void {
  const path = ['unresolvedSteps', index, 'reasonCode']
  const code = scheduledPlanningBlockReason.safeParse(item.reasonCode)
  if (!code.success) throw planningFieldFailure('output-validation', 'invalid-scheduled-block-reason', path,
    `reasonCode 必须填写 ${scheduledPlanningBlockReason.options.join('、')} 之一，不得删除真实的未解决步骤。`)
  const repair = repairableBlockReasons[code.data]
  if (repair) throw planningFieldFailure('output-validation', code.data, path,
    `${repair} 重新评估该步骤；若仍有真实的业务输入或能力缺口，保留该步骤并给出准确原因。`)
  if (code.data === 'NO_AUTHORIZED_EMPLOYEE') {
    if (context.hasEmployees) throw planningFieldFailure('output-validation', 'scheduled-catalog-not-empty', path,
      `本轮已有可执行员工。请核对职责和业务要求，不能将缺少专属连接器技能视为无授权员工。${gapRule}`)
    return
  }

  // The reason is display text, not evidence. Check every gap, including secondary causes.
  const gaps = scheduledPlanningGaps.safeParse(item.gaps)
  const expected = code.data === 'EMPLOYEE_CAPABILITY_MISSING' ? 'professional-capability' : 'business-input'
  if (!gaps.success || gaps.data.some(gap => gap.kind !== expected || !context.goal.includes(gap.source) ||
    isClientTriggerGap(context.goal, gap.source, gap.missing) ||
    (gap.kind === 'professional-capability' && !requiredCapabilities.includes(gap.missing)))) {
    throw planningFieldFailure('output-validation', 'unverified-scheduled-gap', ['unresolvedSteps', index, 'gaps'],
      `客户端已配置触发时间，外部授权在启用或执行时核验。请排除这两类条件后重新检查每个缺口；无业务缺口则生成节点，有真实缺口必须保留。${gapRule}`)
  }
}
