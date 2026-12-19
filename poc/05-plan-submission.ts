/** Explicit, billable gateway acceptance check. This never changes the feature allowlist.
 * Set SEP_GATEWAY_URL, SEP_PROBE_MODEL_ID, SEP_PROBE_EMPLOYMENT_TOKEN and an absolute
 * SEP_PROBE_WORK_DIR outside the checkout, then run: node --import tsx poc/05-plan-submission.ts --live
 */
import { randomUUID } from 'node:crypto'
import { isAbsolute, join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { setLogSink } from '../electron/common/logger'
import { validatePlanSubmission } from '../electron/domain/plan-submission'
import type { PlanSubmission } from '../electron/pi/sdk/pi-agent-runtime'
import { PiCodingAgentAdapter } from '../electron/pi/sdk/pi-coding-agent-adapter'

async function main() {
  const { SEP_GATEWAY_URL: gatewayUrl, SEP_PROBE_MODEL_ID: modelId, SEP_PROBE_EMPLOYMENT_TOKEN: token,
    SEP_PROBE_WORK_DIR: root } = process.env
  if (!process.argv.includes('--live') || !gatewayUrl || !modelId || !token || !root || !isAbsolute(root)) {
    console.error('Not verified: --live, explicit gateway, model, test authorization and absolute work directory required.')
    process.exitCode = 2
    return
  }
  const url = new URL(gatewayUrl)
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) throw new Error('Invalid gateway')
  setLogSink(() => {})
  const adapter = new PiCodingAgentAdapter([])
  for (const count of [1, 2, 4]) {
    const runId = randomUUID()
    const workspaceDir = join(root, runId)
    const calls: PlanSubmission[] = []
    const nodes = Array.from({ length: count }, (_, i) => ({ id: `n${i}`, stepId: `s${i}`, title: `阶段 ${i}`,
      subscriptionId: 'synthetic', modelId, objective: '校验参数完整性', expectedOutput: `结果 ${i}`, deliverables: [],
      instruction: `检查 "表格" 和路径 A\\B\n${'Example entry. '.repeat(count === 4 ? 150 : 1)}${runId}-${i}`,
      dependsOn: i ? [`n${i - 1}`] : [] }))
    const expected = { title: '传输验证', nodes, candidateMatches: [], unresolvedSteps: [],
      intentAnalysis: { summary: '仅测试传输', steps: nodes.map((node, i) => ({ id: node.stepId, title: node.title,
        requiredCapabilities: [], requiredCapabilityIds: [], dependsOn: i ? [`s${i - 1}`] : [] })) } }
    const session = await adapter.createSession({ runId, workspaceDir, gatewayUrl, modelId,
      agentDir: join(workspaceDir, 'agent'), sessionDir: join(workspaceDir, 'sessions'),
      disableTools: true, disableSkills: true, mcpServers: [], authorizeTool: async () => false,
      getAccessToken: async () => token, onPlanSubmission: result => calls.push(result),
      transformSystemPrompt: () => '只调用一次 submit_plan，逐字段原样复制给定参数，不要执行计划。',
    })
    const timer = setTimeout(() => { void session.abort().catch(() => {}) }, 120_000)
    try {
      await session.prompt(`请用 submit_plan 提交以下测试草稿，保留空格、换行和标点：\n${JSON.stringify(expected)}`)
      const call = calls[0]
      if (calls.length !== 1 || call?.kind !== 'submitted') throw new Error('Missing or incomplete submission')
      const actual: unknown = JSON.parse(call.raw)
      validatePlanSubmission(actual)
      if (!isDeepStrictEqual(actual, expected)) throw new Error('Changed arguments')
      console.log(`PASS: ${count} nodes, ${call.raw.length} argument characters`)
    } finally { clearTimeout(timer); await session.dispose() }
  }
  console.log('All three probe requests matched. No configuration was changed.')
}

void main().catch(() => {
  console.error('Not verified: gateway request failed or submit_plan arguments did not match. Keep the JSON path.')
  process.exitCode = 1
})
