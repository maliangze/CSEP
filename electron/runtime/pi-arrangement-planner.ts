import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { logger, type LogFields } from '../common/logger'
import { planningCorrectionIssues, planningErrorFields, planningFieldFailure, type PlanningPhase } from '../errors/planning-diagnostics'
import { planSubmissionEnabled } from '../common/runtime-config'
import { AppError } from '../errors/app-error'
import { scheduledDeliveryPlanningRules, scheduledCompletionPlanningRule, scheduledRemoteQueryPlanningRule } from '../domain/scheduled-task'
import { scheduledArrangementBlockRules, scheduledTriggerPlanningRules } from '../domain/scheduled-planning'
import type { TaskExecutionEvent } from '../../src/shared/types'
import {
  parseArrangementPlannerOutput,
  type ArrangementPlannerEmployee,
  type ArrangementPlannerPort,
  type ArrangementPlanningProgress,
  type ArrangementPlanningResult,
} from '../domain/arrangement-planner'
import {
  buildArrangementPlannerInput,
  buildArrangementPlannerUserPrompt,
  buildArrangementPlannerRepairPrompt,
  arrangementPlannerRules,
  buildPlanSubmissionRepair,
  buildArrangementReplacementPrompt,
  ARRANGEMENT_REPLACEMENT_RULES,
  isArrangementPlannerValidationPhase,
} from '../domain/arrangement-planner-prompts'
import { transformArrangementPlannerSystemPrompt } from '../pi/sdk/pi-planner-system-prompt'
import type { PiAgentRuntime, PlanSubmission } from '../pi/sdk/pi-agent-runtime'
import { PiTaskWorker, type PiTaskWorkerOptions } from '../pi/sdk/pi-task-worker'
import type { TaskToolPolicy, TaskWorkerPort } from './run-types'
import type { ModelTraceFactory, ModelTraceRecorder } from '../domain/model-trace'
import { runtimePhaseLabel } from '../common/runtime-log-format'
import { requiredArrangementMediaTools } from '../domain/arrangement-media-availability'
import { ModelOutputJsonError, parseModelOutputJson } from '../common/model-output-json'
import { correctionStopMessage, ModelOutputCorrection, type ModelOutputStop } from './model-output-correction'

function stoppedCorrection(stop: ModelOutputStop): AppError {
  return new AppError('PLANNING_FAILED', { message: correctionStopMessage(stop), details: { correctionStop: stop } })
}

export interface ArrangementPlannerRuntimeOptions {
  createModelTrace?: ModelTraceFactory
  development?: boolean
  gatewayUrl: string
  workspaceRoot: string
  getRefreshToken: () => string
  onAuthenticationRequired: () => void
  runtime?: PiAgentRuntime
  createWorker?: (options: PiTaskWorkerOptions) => TaskWorkerPort
  plannerSubscriptionId?: string
  plannerModelId?: string
  additionalSkillPaths?: readonly string[]
  getAgentDir?: (planningId: string) => string
  getSessionDir?: (planningId: string) => string
}

export interface ArrangementPlannerWorkerContext {
  planningId: string
  subscriptionId: string
  modelId: string
  workspaceDir: string
  agentDir: string
  sessionDir: string
}

const PLANNER_POLICY: Omit<TaskToolPolicy, 'workspaceDir'> = {
  allowedTools: [],
  allowedPaths: [],
  deniedPaths: [],
  commandPolicy: 'disabled',
  approvalMode: 'auto-approve',
}

const log = logger.child('arrangement-planner')

/**
 * Runs the arrangement planner in a private Pi session.
 *
 * This is deliberately a runtime adapter: service code only depends on the
 * ArrangementPlannerPort and never sees PiTaskWorker or Pi SDK types.
 */
export class PiArrangementPlanner implements ArrangementPlannerPort {
  private readonly planningControllers = new Map<string, AbortController>()

  constructor(private readonly options: ArrangementPlannerRuntimeOptions) {}

  cancel(planningId: string): void {
    this.planningControllers.get(planningId)?.abort()
  }

  async findReplacement(input: Parameters<NonNullable<ArrangementPlannerPort['findReplacement']>>[0]): Promise<{ subscriptionId: string; rationale: string } | null> {
    const planningId = input.planningId
    input.signal?.throwIfAborted()
    const stage = input.stage ?? 'authorized'
    const requiredMediaTools = requiredArrangementMediaTools(input.node)
    const employees = input.employees.filter(employee => employee.subscriptionId !== input.node.subscriptionId && (stage === 'authorized'
      ? employee.status === 'ACTIVE' && employee.canExecute !== false && employee.allowedModels.includes(input.node.modelId) &&
        requiredMediaTools.every(tool => employee.mediaTools?.[tool]?.state === 'available')
      : employee.source === stage && employee.canApply === true))
    if (!employees.length) return null
    const plannerEmployee = selectPlannerEmployee(input.plannerEmployees ?? employees, this.options, input.plannerModelId)
    const modelId = input.plannerModelId ?? plannerEmployee.allowedModels[0]
    if (!modelId) return null
    const controller = new AbortController()
    const correction = new ModelOutputCorrection()
    const lifetime = AbortSignal.any([controller.signal, correction.signal])
    const abort = () => controller.abort()
    input.signal?.addEventListener('abort', abort, { once: true })
    this.planningControllers.set(planningId, controller)
    try {
      const prompt = buildArrangementReplacementPrompt({ ...input, employees, stage })
      const trace = input.taskId ? this.options.createModelTrace?.({ taskId: input.taskId, runId: planningId,
        title: input.taskGoal, phase: '替代伙伴匹配' }) : undefined
      let selection: { subscriptionId: string; rationale: string } | null = null
      let accepted = false
      let rejectTool!: (error: Error) => void
      const toolFailure = new Promise<never>((_, reject) => { rejectTool = reject })
      const worker = this.createWorker(planningId, plannerEmployee, modelId, event => {
        if (event.type === 'tool_execution_start') rejectTool(new AppError('PLANNING_FAILED'))
      }, async response => {
        lifetime.throwIfAborted()
        validateSettledResponse(response)
        accepted = false
        selection = null
        try {
          const parsed = parseReplacementJson(response.text)
          if (parsed && !employees.some(employee => employee.subscriptionId === parsed.subscriptionId)) {
            throw new Error('subscriptionId is not in the candidate catalog')
          }
          selection = parsed
          accepted = true
        } catch (error) {
          const stop = correction.next(error instanceof ModelOutputJsonError ? error.code : error instanceof Error ? error.message : 'invalid-selection')
          if (stop) throw stoppedCorrection(stop)
          const hint = error instanceof ModelOutputJsonError ? error.hint : ''
          return { continueWith: `替代伙伴匹配回复校验未通过。${hint}只能返回目录中的 subscriptionId 与非空 rationale，或 null。不得生成编排计划。\n${prompt}` }
        }
      }, trace, input.taskGoal, '替代伙伴匹配', ARRANGEMENT_REPLACEMENT_RULES)
      let abortHandler!: () => void
      const aborted = new Promise<never>((_resolve, reject) => {
        abortHandler = () => { void worker.abort().catch(() => undefined); reject(controller.signal.aborted ? createAbortError() : stoppedCorrection('correction-timeout')) }
        lifetime.addEventListener('abort', abortHandler, { once: true })
      })
      try {
        if (lifetime.aborted) { abortHandler(); await aborted }
        else await Promise.race([worker.run(prompt), aborted, toolFailure])
        lifetime.throwIfAborted()
        if (!accepted) throw new AppError('PLANNING_FAILED')
      } finally {
        lifetime.removeEventListener('abort', abortHandler)
        if (!accepted || lifetime.aborted) await worker.abort().catch(() => undefined)
        await worker.dispose().catch(() => undefined)
      }
      return selection
    } finally {
      correction.dispose()
      if (input.signal) input.signal.removeEventListener('abort', abort)
      if (this.planningControllers.get(planningId) === controller) this.planningControllers.delete(planningId)
    }
  }

  async plan(input: Parameters<ArrangementPlannerPort['plan']>[0]): Promise<ArrangementPlanningResult> {
    const { planningId, draft, employees, plannerEmployees, signal, onProgress } = input
    const stage = input.planningStage ?? input.diagnosticContext?.employeeScope ?? 'authorized'
    const stageTitle = { authorized: '第一阶段：已授权伙伴匹配', enterprise: '第二阶段：企业伙伴推荐', platform: '第三阶段：平台伙伴推荐' }[stage]
    const trace = this.options.createModelTrace?.({ taskId: draft.id, runId: planningId, title: draft.goal, phase: stageTitle })
    const context: LogFields = {
      planningId, runId: planningId, draftId: draft.id, draftRevision: draft.revision,
      round: input.diagnosticContext?.round ?? 1,
      employeeScope: input.diagnosticContext?.employeeScope ?? employees[0]?.source ?? 'authorized',
      modelId: input.modelId ?? input.plannerModelId ?? this.options.plannerModelId,
      employeeCount: employees.length, existingNodeCount: draft.nodes.length,
      unresolvedStepCount: draft.unresolvedSteps?.length ?? 0,
      taskTitle: draft.goal,
    }
    const workerEvents: TaskExecutionEvent[] = []
    let phase: PlanningPhase = 'initialization'
    let phaseStartedAt = Date.now()
    let primaryError = false
    const nextPhase = (next: PlanningPhase, fields: LogFields = {}): void => {
      void trace?.({ phase: stageTitle, kind: 'status', text: `规划环节“${runtimePhaseLabel(phase)}”完成；耗时 ${Date.now() - phaseStartedAt} 毫秒` }).catch(() => undefined)
      log.info('planning phase completed', { ...context, phase, elapsedMs: Date.now() - phaseStartedAt, ...fields })
      phase = next
      phaseStartedAt = Date.now()
      log.info('planning phase started', { ...context, phase })
    }
    log.info('planning phase started', { ...context, phase })
    const controller = new AbortController()
    const externalAbortHandler = (): void => controller.abort()
    const correction = new ModelOutputCorrection(input.onCorrection)
    this.planningControllers.set(planningId, controller)
    if (signal) {
      if (signal.aborted) controller.abort()
      else signal.addEventListener('abort', externalAbortHandler, { once: true })
    }

    try {
      const planningSignal = AbortSignal.any([controller.signal, correction.signal])
      throwIfAborted(planningSignal)
      const selectedModelId = input.modelId ?? input.plannerModelId ?? this.options.plannerModelId
      const plannerEmployee = selectPlannerEmployee(plannerEmployees ?? employees, this.options, selectedModelId)
      const plannerModelId = selectedModelId ?? plannerEmployee.allowedModels[0] ?? ''
      context.modelId = plannerModelId
      context.subscriptionId = plannerEmployee.subscriptionId
      const { scheduledContext } = input
      const planningData = { ...buildArrangementPlannerInput(draft, employees, stage), ...(scheduledContext ? { scheduledContext } : {}) }
      let submit = draft.mode === 'auto' && planSubmissionEnabled(this.options.gatewayUrl, plannerModelId)
      const probe = submit && !scheduledContext && this.options.development === true && draft.probeSubmission === true
      const prompt = buildArrangementPlannerUserPrompt(planningData, submit)
      let submission: PlanSubmission | undefined
      let unsupported = false
      let previousPlan: string | undefined
      context.submissionMode = submit ? 'submit_plan' : 'json'
      const reportProbe = (status: string, call?: PlanSubmission) => {
        if (!probe) return
        const mode = submit ? 'submit_plan' : 'json-fallback'
        const detail = call?.kind === 'submitted' ? `参数 ${call.raw.length} 字符` : call?.kind
        const message = [mode, status, detail, `已修正 ${correction.attempts} 次`].filter(Boolean).join(' · ')
        onProgress({ planningId, draftId: draft.id, draftRevision: draft.revision, occurredAt: Date.now(),
          type: 'arrangement_submission_probe', data: { stage, message } })
        log.info('planning submission probe', {
          modelId: plannerModelId, employeeScope: stage, probeMode: context.submissionMode, status,
          probeCall: call?.kind, probeLength: call?.kind === 'submitted' ? call.raw.length : undefined,
          probeCorrections: correction.attempts,
        })
      }
      reportProbe('等待工具提交')

      // submit_plan terminates at the provider boundary. No executable tools are permitted.
      let rejectToolCall!: (error: AppError) => void
      const invalidToolCall = new Promise<never>((_resolve, reject) => { rejectToolCall = reject })
      let settledResponse: { text: string; stopReason?: string } = { text: '' }
      let plannedResult: ArrangementPlanningResult | undefined
      let validationError: unknown
      const createPlanWorker = () => this.createWorker(planningId, plannerEmployee, plannerModelId, event => {
        workerEvents.push(event)
        if (event.type === 'tool_execution_start') {
          rejectToolCall(new AppError('PLANNING_FAILED', {
            message: '自动编排模型返回了异常工具调用，已停止规划，请重试。',
            details: { phase: 'provider-request', reason: 'unexpected-tool-call' },
          }))
          return
        }
      }, async response => {
        throwIfAborted(planningSignal)
        settledResponse = response
        const current = submission
        submission = undefined
        delete context.submissionLength
        plannedResult = undefined
        validationError = undefined
        nextPhase('response-assembly', summarizeWorkerEvents(workerEvents))
        Object.assign(context, {
          stopReason: response.stopReason,
          responseLength: response.text.length,
          responseFingerprint: createHash('sha256').update(response.text).digest('hex'),
        })
        try {
          validateSettledResponse(response, submit)
          const raw = submit ? submittedPlan(current) : response.text
          if (submit) context.submissionLength = raw.length
          plannedResult = parseArrangementPlannerOutput(raw, draft, employees, nextPhase, !!scheduledContext, submit)
          reportProbe('草稿校验通过', current)
        } catch (error) {
          reportProbe('草稿校验失败', current)
          validationError = error
          if (!(error instanceof AppError) || error.code !== 'PLANNING_FAILED' ||
            !isArrangementPlannerValidationPhase(error.details?.phase) ||
            response.stopReason === 'error' || response.stopReason === 'aborted') throw error
          throwIfAborted(planningSignal)
          const key = JSON.stringify([error.details.phase, error.details.reason, error.details.syntaxCode,
            planningCorrectionIssues(error).map(issue => `${issue.path}:${issue.code}`).sort()])
          const stop = correction.next(key, error.details.phase.startsWith('json') ? 'json' :
            /mediaRequirements|artifact/.test(key) ? 'media' : key.includes('deliverables') ? 'files' : 'fields')
          if (stop) {
            log.warn('planning output correction stopped', { ...context, stop, attempts: correction.attempts })
            throw stoppedCorrection(stop)
          }
          log.warn('planning output rejected; requesting correction', { ...context, ...planningErrorFields(error) })
          void trace?.({ phase: stageTitle, kind: 'status', text: `规划校验失败，继续修正\n${JSON.stringify(planningErrorFields(error), null, 2)}` }).catch(() => undefined)
          if (current?.kind === 'submitted' && error.details.phase !== 'json-parse' && error.details.phase !== 'response-assembly') {
            previousPlan = current.raw
          }
          const continueWith = submit ? buildPlanSubmissionRepair(error, previousPlan)
            : buildArrangementPlannerRepairPrompt(error.details.phase, planningData, error)
          nextPhase('provider-request', { promptLength: continueWith.length })
          return { continueWith }
        }
      }, trace, draft.goal, stageTitle, undefined, scheduledContext ? { fullFileAccess: draft.permissions.preset === 'full-local' } : undefined,
      submit ? result => {
        if (result.kind === 'unsupported') unsupported = true
        else submission = result
      } : undefined)
      let worker = createPlanWorker()
      let abortHandler: (() => void) | null = null
      const abortPromise = new Promise<never>((_resolve, reject) => {
        abortHandler = (): void => {
          void worker.abort().catch(() => undefined)
          reject(controller.signal.aborted ? createAbortError() : stoppedCorrection('correction-timeout'))
        }
        if (planningSignal.aborted) abortHandler()
        else planningSignal.addEventListener('abort', abortHandler, { once: true })
      })
      nextPhase('provider-request', { promptLength: prompt.length })
      const runPromise = (async () => {
        try { await worker.run(prompt) } catch (error) {
          if (!submit || !unsupported || correction.attempts || planningSignal.aborted) throw error
          // A rejected tools parameter is not an invalid plan. Retry once in a clean JSON session.
          await worker.dispose()
          throwIfAborted(planningSignal)
          submit = false
          context.submissionMode = 'json-fallback'
          reportProbe('线路拒绝工具，回退正文 JSON', { kind: 'unsupported' })
          log.warn('planning tools unsupported; using JSON', { ...context })
          worker = createPlanWorker()
          await worker.run(buildArrangementPlannerUserPrompt(planningData))
        }
      })()
      // A worker implementation should settle after abort. Keep a rejection
      // handler attached as well so a late SDK rejection cannot become unhandled
      // if the caller's AbortSignal wins the race first.
      void runPromise.catch(() => undefined)

      try {
        await Promise.race([runPromise, abortPromise, invalidToolCall])
        throwIfAborted(planningSignal)
        // A conforming worker follows continueWith until validation succeeds.
        if (validationError) throw validationError
        if (!plannedResult) validateSettledResponse(settledResponse)
        if (!plannedResult) throw new AppError('PLANNING_FAILED', { details: { phase: 'response-assembly', reason: 'empty-response' } })
        const result = plannedResult
        correction.dispose()
        nextPhase('finalization', { nodeCount: result.nodes.length, unresolvedStepCount: result.unresolvedSteps?.length ?? 0 })
        if (result.intentAnalysis) {
          onProgress({
            planningId,
            draftId: draft.id,
            draftRevision: draft.revision,
            type: 'arrangement_plan_ready',
            occurredAt: Date.now(),
            data: {
              stage: 'planning',
              planSummary: result.intentAnalysis.summary,
              planSteps: result.intentAnalysis.steps.map(step => ({ id: step.id, title: step.title })),
            },
          })
        }

        const activeEmployees = employees.filter(employee => employee.status === 'ACTIVE')
        for (const employee of activeEmployees) {
          throwIfAborted(planningSignal)
          onProgress(progressEvent(planningId, draft.id, draft.revision, 'arrangement_employee_considering', employee, {
            stage: 'considering',
          }))
        }

        const selected = new Set<string>()
        for (const node of result.nodes) {
          throwIfAborted(planningSignal)
          if (selected.has(node.subscriptionId)) continue
          const employee = employees.find(candidate => candidate.subscriptionId === node.subscriptionId)
          if (!employee) continue
          selected.add(node.subscriptionId)
          onProgress(progressEvent(planningId, draft.id, draft.revision, 'arrangement_employee_selected', employee, {
            stage: 'selected',
            nodeId: node.id,
            title: node.title,
          }))
        }

        log.info('planning phase completed', { ...context, phase, elapsedMs: Date.now() - phaseStartedAt, nodeCount: result.nodes.length, unresolvedStepCount: result.unresolvedSteps?.length ?? 0 })
        await trace?.({ phase: stageTitle, kind: 'status', text: `本阶段规划完成；执行节点 ${result.nodes.length} 个；未匹配步骤 ${result.unresolvedSteps?.length ?? 0} 个` })
        return result
      } catch (error) {
        primaryError = true
        if (isUnsupportedModelError(error)) {
          throw new AppError('PLANNING_FAILED', {
            message: '当前选择的模型未配置在服务端账号组中。请管理员同步可用模型，或选择其他模型后重试。',
            cause: error,
          })
        }
        throw error
      } finally {
        correction.dispose()
        if (abortHandler) planningSignal.removeEventListener('abort', abortHandler)
        await worker.dispose().catch((error: unknown) => {
          log.error('planning cleanup failed', { ...context, ...planningErrorFields(error), phase: 'cleanup' })
          if (!primaryError) {
            phase = 'cleanup'
            throw error
          }
        })
      }
    } catch (error) {
      const cancelled = controller.signal.aborted || (error instanceof Error && error.name === 'AbortError')
      const fields = planningErrorFields(error)
      const failurePhase = fields.phase ?? phase
      const details = { ...context, ...summarizeWorkerEvents(workerEvents), ...fields, phase: failurePhase, elapsedMs: Date.now() - phaseStartedAt }
      if (cancelled) log.info('planning cancelled', details)
      else log.error('planning phase failed', details)
      await trace?.({ phase: stageTitle, kind: 'status', text: `${cancelled ? '规划取消' : '规划失败'}\n${JSON.stringify(details, null, 2)}` })
      throw error
    } finally {
      if (signal) signal.removeEventListener('abort', externalAbortHandler)
      if (this.planningControllers.get(planningId) === controller) this.planningControllers.delete(planningId)
    }
  }

  private createWorker(
    planningId: string,
    plannerEmployee: ArrangementPlannerEmployee,
    modelId: string,
    onEvent: PiTaskWorkerOptions['onEvent'],
    onResponseSettled: PiTaskWorkerOptions['onResponseSettled'],
    modelTrace?: ModelTraceRecorder,
    taskTitle?: string,
    tracePhase?: string,
    systemRules?: string,
    scheduledDelivery?: { fullFileAccess: boolean },
    onPlanSubmission?: (result: PlanSubmission) => void,
  ): TaskWorkerPort {
    const workspaceDir = this.options.workspaceRoot
    const context: PiTaskWorkerOptions['context'] = {
      modelTrace, taskTitle, tracePhase,
      taskId: planningId,
      runId: planningId,
      subscriptionId: plannerEmployee.subscriptionId,
      modelId,
      gatewayUrl: this.options.gatewayUrl,
      workspaceDir,
      agentDir: this.options.getAgentDir?.(planningId) ?? join(workspaceDir, '.pi-arrangement-planning', planningId, 'agent'),
      sessionDir: this.options.getSessionDir?.(planningId) ?? join(workspaceDir, '.pi-arrangement-planning', planningId, 'sessions'),
      additionalSkillPaths: this.options.additionalSkillPaths ? [...this.options.additionalSkillPaths] : undefined,
      disableTools: true,
      onPlanSubmission,
      jsonObjectResponse: !systemRules && !onPlanSubmission, // Replacement can also legitimately return null.
      scheduledPlanSubmission: !!onPlanSubmission && !!scheduledDelivery,
      transformSystemPrompt: prompt => {
        if (systemRules) return systemRules
        const rules = onPlanSubmission ? arrangementPlannerRules(true) : transformArrangementPlannerSystemPrompt(prompt)
        return scheduledDelivery
          ? `${rules}\n\n【定时编排补充协议】\n在五个必填顶层字段之外，按下方执行条件规则填写或省略 completionRequirements。\n与通用编排规则有冲突时，以下定时规则优先。\n${scheduledTriggerPlanningRules}\n${scheduledArrangementBlockRules}\n${scheduledDeliveryPlanningRules(scheduledDelivery.fullFileAccess)}\n${scheduledCompletionPlanningRule}\n${scheduledRemoteQueryPlanningRule}`
          : rules
      },
      toolPolicy: {
        ...PLANNER_POLICY,
        allowedPaths: [workspaceDir],
        workspaceDir,
      },
    }

    if (!context.modelId || !plannerEmployee.allowedModels.includes(context.modelId)) {
      throw new Error('The arrangement planner model is not allowed for the selected employee.')
    }

    const workerOptions: PiTaskWorkerOptions = {
      context,
      getRefreshToken: this.options.getRefreshToken,
      onAuthenticationRequired: this.options.onAuthenticationRequired,
      onApprovalRequest: async () => false,
      onEvent,
      onResponseSettled,
      runtime: this.options.runtime,
    }
    return this.options.createWorker?.(workerOptions) ?? new PiTaskWorker(workerOptions)
  }
}

function parseReplacementJson(raw: string): { subscriptionId: string; rationale: string } | null {
  const trimmed = raw.trim()
  const value = parseModelOutputJson(trimmed)
  if (value === null) return null
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid employee replacement response')
  const record = value as Record<string, unknown>
  if (Object.keys(record).length !== 2 || typeof record.subscriptionId !== 'string' || !record.subscriptionId.trim() ||
    typeof record.rationale !== 'string' || !record.rationale.trim()) throw new Error('Invalid employee replacement response')
  return { subscriptionId: record.subscriptionId, rationale: record.rationale }
}

function submittedPlan(submission?: PlanSubmission): string {
  if (submission?.kind === 'submitted') return submission.raw
  const reason = submission?.kind ?? 'missing'
  const detail = reason === 'multiple' ? '一次只能提交一份草稿，不能并行调用多个工具。'
    : reason === 'unexpected' ? '规划阶段只允许 submit_plan，不允许调用其他工具。'
      : reason === 'incomplete' ? '上次工具调用未完整结束，请补交完整参数。' : '没有收到 submit_plan 调用，正文不作为草稿。'
  throw planningFieldFailure('response-assembly', `submission-${reason}`, [], detail)
}

function validateSettledResponse(response: { text: string; stopReason?: string }, submit = false): void {
  if (response.stopReason === 'length') {
    throw new AppError('PLANNING_FAILED', {
      message: '规划模型输出达到上限，回复未完整生成。',
      details: { phase: 'response-assembly', reason: 'output-truncated' },
    })
  }
  if (response.stopReason && response.stopReason !== 'stop') {
    throw new AppError('PLANNING_FAILED', {
      message: '规划模型未正常结束，未生成可用的规划结果。',
      details: { phase: 'response-assembly', reason: 'response-not-settled' },
    })
  }
  if (!submit && !response.text.trim()) {
    throw new AppError('PLANNING_FAILED', {
      message: '规划模型没有返回正文，无法生成规划。',
      details: { phase: 'response-assembly', reason: 'empty-response' },
    })
  }
}

function summarizeWorkerEvents(events: readonly TaskExecutionEvent[]): LogFields {
  return {
    eventCount: events.length,
    eventTypes: [...new Set(events.map(event => event.type))],
    textDeltaCount: events.filter(event => event.type === 'text_delta').length,
    messageEndCount: events.filter(event => event.type === 'message_end').length,
    textDeltaLength: events.reduce((length, event) => length + (event.type === 'text_delta' ? readTextDelta(event.data)?.length ?? 0 : 0), 0),
    messageTextLength: events.reduce((length, event) => length + (event.type === 'message_end' ? readMessageText(event.data)?.length ?? 0 : 0), 0),
  }
}

function selectPlannerEmployee(
  employees: readonly ArrangementPlannerEmployee[],
  options: ArrangementPlannerRuntimeOptions,
  modelId?: string,
): ArrangementPlannerEmployee {
  const candidate = options.plannerSubscriptionId
    ? employees.find(employee => employee.subscriptionId === options.plannerSubscriptionId)
    : employees.find(employee => employee.status === 'ACTIVE' && employee.allowedModels.length > 0 && (!modelId || employee.allowedModels.includes(modelId)))
  if (!candidate || candidate.status !== 'ACTIVE' || candidate.allowedModels.length === 0) {
    if (modelId) {
      throw new AppError('MODEL_NOT_ALLOWED', {
        message: '当前选择的模型不属于可用于自动编排的伙伴，请刷新伙伴列表后重新选择。',
      })
    }
    throw new Error('No active silicon employee with an allowed model is available for arrangement planning.')
  }
  if (modelId && !candidate.allowedModels.includes(modelId)) {
    throw new AppError('MODEL_NOT_ALLOWED', {
      message: '当前选择的模型不属于可用于自动编排的伙伴，请刷新伙伴列表后重新选择。',
    })
  }
  return candidate
}

function isUnsupportedModelError(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  const message = error.message
  const jsonStart = message.indexOf('{')
  if (jsonStart >= 0) {
    try {
      const body = JSON.parse(message.slice(jsonStart)) as unknown
      if (body && typeof body === 'object' && !Array.isArray(body)) {
        const value = body as Record<string, unknown>
        if (value.type === 'model_not_found') return true
      }
    } catch {
      return /model_not_found/i.test(message)
    }
  }
  return /model_not_found/i.test(message)
}

function progressEvent(
  planningId: string,
  draftId: string,
  draftRevision: number,
  type: Extract<ArrangementPlanningProgress['type'], 'arrangement_employee_considering' | 'arrangement_employee_selected'>,
  employee: ArrangementPlannerEmployee,
  data: ArrangementPlanningProgress['data'],
): ArrangementPlanningProgress {
  return {
    planningId,
    draftId,
    draftRevision,
    type,
    occurredAt: Date.now(),
    data: {
      ...data,
      subscriptionId: employee.subscriptionId,
      employeeId: employee.employeeId,
    },
  }
}

function readTextDelta(data: unknown): string | null {
  if (!data || typeof data !== 'object') return null
  const text = (data as { text?: unknown }).text
  return typeof text === 'string' ? text : null
}

function readMessageText(data: unknown): string | null {
  if (!data || typeof data !== 'object') return null
  const message = (data as { message?: unknown }).message
  if (!message || typeof message !== 'object') return null
  if ((message as { role?: unknown }).role !== 'assistant') return null
  const content = (message as { content?: unknown }).content
  if (!Array.isArray(content)) return null
  const text = content
    .filter((part): part is { type?: unknown; text?: unknown } => Boolean(part) && typeof part === 'object')
    .filter(part => part.type === 'text' && typeof part.text === 'string')
    .map(part => part.text as string)
    .join('')
  return text || null
}



function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw createAbortError()
}


function createAbortError(): DOMException {
  return new DOMException('Arrangement planning was cancelled.', 'AbortError')
}
