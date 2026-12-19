import { z } from 'zod'
import { planningFieldFailure } from '../errors/planning-diagnostics'

const name = z.string().min(1).regex(/\S/)
const ids = z.array(name)
const objects = z.array(z.looseObject({}))

// Check the transport envelope before the legacy reader can default missing fields.
// Detailed work contracts, permissions and dependency validation stay in the planner.
const planSubmission = z.strictObject({
  title: name,
  intentAnalysis: z.object({ summary: z.string(), steps: z.array(z.object({
    id: name, title: name, requiredCapabilities: ids, requiredCapabilityIds: ids.optional(), dependsOn: ids,
  })).min(1) }),
  nodes: z.array(z.looseObject({
    id: name, stepId: name, subscriptionId: name, modelId: name, title: name, objective: name,
    instruction: name, expectedOutput: name, dependsOn: ids, deliverables: objects,
    inputRefs: objects.optional(), mediaRequirements: objects.optional(), knowledgeQuery: z.string().optional(),
  })).max(32),
  unresolvedSteps: z.array(z.object({ stepId: name, reason: name, requiredCapabilities: ids, requiredCapabilityIds: ids.optional() })),
  candidateMatches: z.array(z.object({ stepId: name, employeeId: name, rationale: name })),
})

// The scheduled planner validates references and conditions after reading the envelope.
const scheduledPlanSubmission = planSubmission.extend({
  assessmentItems: objects.optional().describe('定时任务的可选成果核对项，按定时编排补充协议填写。'),
  completionRequirements: objects.optional().describe('定时业务查询和外部操作的执行条件，纯本地任务省略。'),
})

function submissionTool(schema: typeof planSubmission | typeof scheduledPlanSubmission) {
  const { $schema: _schema, ...parameters } = z.toJSONSchema(schema, { target: 'draft-7', io: 'input' })
  return { type: 'function', strict: false,
    name: 'submit_plan', description: '提交本阶段完整草稿供程序校验和用户确认。不会执行任务。', parameters,
  } as const
}
export const submitPlanTool = submissionTool(planSubmission)
export const scheduledSubmitPlanTool = submissionTool(scheduledPlanSubmission)

export function validatePlanSubmission(value: unknown, scheduled = false): void {
  const result = (scheduled ? scheduledPlanSubmission : planSubmission).safeParse(value)
  if (result.success) return
  const issue = result.error.issues[0]!
  const expectation = issue.code === 'invalid_type' ? `此字段必须是 ${issue.expected}，不能缺失或为 null。`
    : issue.code === 'unrecognized_keys' ? '请删除工具协议之外的顶层字段。'
      : issue.code === 'too_big' ? '最多提交 32 个节点。' : '请按工具协议填写非空值。'
  throw planningFieldFailure('output-validation', 'invalid-plan-submission', issue.path, expectation)
}
