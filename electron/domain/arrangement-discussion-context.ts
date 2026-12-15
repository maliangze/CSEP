import type { ArrangementExecutionSnapshot, ArrangementMediaSummary, ArrangementNodeExecutionSnapshot, ArrangementOutputFile } from '../../src/shared/types'
import type { ScheduledOperation } from '../../src/shared/scheduled-tasks'
import { matchesDeliveryPath } from './arrangement-delivery'
import type { EffectiveTaskPermissionPolicy, WorkPlan } from './arrangement-plan'

export interface ArrangementDiscussionToolAccess {
  workspaceDir: string
  permissions: EffectiveTaskPermissionPolicy
}

export interface ArrangementDiscussionExecution {
  status: ArrangementExecutionSnapshot['status'] | null
  nodes: Array<Pick<ArrangementNodeExecutionSnapshot, 'nodeId' | 'status' | 'finalFiles'>>
  outputFiles: ArrangementOutputFile[]
  media: Array<ArrangementMediaSummary & { generationStatus?: string; saveStatus?: string }>
}

type DiscussionScheduledOperation = Pick<ScheduledOperation, 'tool' | 'status' | 'reason' | 'impact'> & {
  target?: string
  action?: string
  confirmation?: NonNullable<ScheduledOperation['delivery']>['confirmation']
}

export interface ArrangementDiscussionInterpreterInput {
  knowledge?: import('../../src/shared/knowledge-selection').KnowledgeSelection
  attachmentRefs?: import('../../src/shared/attachment-contracts').AttachmentRef[]
  attachmentSessionId?: string
  vision?: boolean | null
  taskId: string
  subscriptionId: string
  modelId: string
  title: string
  goal: string
  userMessage: string
  history: Array<{ role: 'user' | 'assistant'; content: string }>
  selectedExecution: {
    taskId: string
    number: number
    status: string
    workspace: string | null
    scheduled?: { operations: DiscussionScheduledOperation[] }
    nodes: Array<{ id: string; title: string; state: string | null; dependsOn: string[] }>
    files: Array<{ relativePath: string; verification: 'accepted-delivery' | 'workspace-output'; nodeId?: string; artifactId?: string }>
    media: Array<Pick<ArrangementMediaSummary, 'nodeId' | 'kind' | 'phase' | 'issue' | 'operation'> & {
      generationStatus?: string
      saveStatus?: string
      outputs: Array<Pick<ArrangementMediaSummary['outputs'][number], 'artifactId' | 'status'>>
    }>
  }
  runs: Array<{ taskId: string; number: number; outcome: string; startedAt: number; endedAt: number | null; nodeId?: string; fileNames?: string[] }>
}

export function discussionScheduledOperations(operations: ScheduledOperation[] = []): DiscussionScheduledOperation[] {
  return operations.slice(-64).map(({ tool, status, target, delivery, reason, impact }) => ({
    tool, status, target: delivery?.target ?? target, action: delivery?.action, confirmation: delivery?.confirmation, reason, impact,
  }))
}

export function discussionToolAccess(plan: WorkPlan, workspaceDir: string | null): ArrangementDiscussionToolAccess | null {
  if (!workspaceDir) return null
  return { workspaceDir, permissions: plan.permissions }
}

export function discussionExecutionDetails(plan: WorkPlan, execution: ArrangementDiscussionExecution | null): Pick<
  ArrangementDiscussionInterpreterInput['selectedExecution'], 'nodes' | 'files' | 'media'
> {
  const states = new Map(execution?.nodes.map(node => [node.nodeId, node]))
  const nodes = plan.nodes.map(node => ({ id: node.id, title: node.title, state: states.get(node.id)?.status ?? null, dependsOn: node.dependsOn }))
  const files = new Map<string, ArrangementDiscussionInterpreterInput['selectedExecution']['files'][number]>()
  for (const node of plan.nodes) {
    const state = states.get(node.id)
    if (state?.status !== 'completed') continue
    const declared = new Map(node.deliverables?.map(file => [file.id, file]))
    for (const file of state.finalFiles) {
      const planned = declared.get(file.id)
      if (!planned || file.format !== planned.format || !matchesDeliveryPath(planned, file.path, !!plan.scheduledOrigin)) continue
      files.set(file.path.replaceAll('\\', '/'), { relativePath: file.path, verification: 'accepted-delivery', nodeId: node.id,
        ...(file.sourceArtifact ? { artifactId: file.sourceArtifact.artifactId } : {}) })
    }
  }
  for (const file of execution?.outputFiles ?? []) {
    const key = file.path.replaceAll('\\', '/')
    if (!files.has(key)) files.set(key, { relativePath: file.path, verification: 'workspace-output' })
  }
  const known = new Set(nodes.map(node => node.id))
  const media = (execution?.media ?? []).filter(job => known.has(job.nodeId)).slice(-24).map(job => ({
    nodeId: job.nodeId, kind: job.kind, operation: job.operation, phase: job.phase,
    generationStatus: job.generationStatus, saveStatus: job.saveStatus, issue: job.issue?.slice(0, 500),
    outputs: job.outputs.slice(0, 24).map(({ artifactId, status }) => ({ artifactId, status })),
  }))
  return { nodes, files: [...files.values()].slice(0, 50), media }
}
