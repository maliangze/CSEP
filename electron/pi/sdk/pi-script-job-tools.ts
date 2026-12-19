import type { PiDefineTool } from './pi-coding-agent-adapter'
import { Type } from 'typebox'
import { z } from 'zod'
import type { ScriptJobSnapshot } from '../../runtime/script-job-manager'
import type { ScriptJobWork } from '../../runtime/scoped-script-jobs'

export const scriptJobToolNames: ReadonlySet<string> = new Set(['job_list', 'job_output', 'job_kill'])

function jobView(job: ScriptJobSnapshot, output = false) {
  const { jobId, engine, purpose, state, background, timeoutMs, createdAt, startedAt, endedAt, execution, delivery, continuation, recordingFailed } = job
  return { jobId, engine, purpose, status: state, mode: background ? 'background' : 'foreground', timeoutMs,
    createdAt, startedAt, endedAt, continuation, recordingFailed, ...(output && execution && { execution }),
    ...(output && delivery && { export: delivery.result, ...(delivery.receipt && { exportReceipt: delivery.receipt }) }) }
}

const response = (value: unknown) => ({ content: [{ type: 'text' as const, text: JSON.stringify(value) }], details: {} })
const input = z.strictObject({ jobId: z.uuid() })
const jobParameters = Type.Object({ jobId: Type.String({ format: 'uuid' }) }, { additionalProperties: false })

export function scriptJobTools(defineTool: PiDefineTool, jobs: ScriptJobWork) {
  return [defineTool({ name: 'job_list', label: '查询脚本任务', description: 'List existing script jobs in this conversation without waiting or starting a new job.',
    parameters: Type.Object({}, { additionalProperties: false }),
    async execute(_id, _params, signal) { signal?.throwIfAborted(); return response(jobs.list().map(job => jobView(job))) },
  }), defineTool({ name: 'job_output', label: '读取脚本结果', description: 'Read an existing script job and its bounded output. Do not poll or rerun a job whose outcome is unverified.',
    parameters: jobParameters,
    async execute(_id, params, signal) {
      signal?.throwIfAborted()
      const job = jobs.get(input.parse(params).jobId)
      if (!job) throw new Error('Script job not found in this conversation.')
      return response(jobView(job, true))
    },
  }), defineTool({ name: 'job_kill', label: '停止脚本任务', description: 'Request stopping one local script job only when the user asks. Does not cancel a submitted remote operation.',
    parameters: jobParameters,
    async execute(_id, params, signal) {
      signal?.throwIfAborted()
      const { jobId } = input.parse(params)
      if (!jobs.get(jobId)) throw new Error('Script job not found in this conversation.')
      const stopRequested = jobs.cancel(jobId)
      return response({ ...jobView(jobs.get(jobId)!), stopRequested })
    },
  })]
}
