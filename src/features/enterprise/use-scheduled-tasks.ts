import { useEffect, useState, useSyncExternalStore } from 'react'
import type { ElectronAPI } from '../../shared/ipc'
import { initialScheduledTaskState, ScheduledTaskClient, scheduledDefinitionSchema, type PendingScheduledCreation } from './scheduled-task-client'
import type { ScheduledCreation, ScheduledCreationRequest } from '../../shared/scheduled-creation'
import { scheduledRetryResultSchema, scheduleTimeResultSchema, type ScheduleTimeRequest, type ScheduleInput, type ScheduledDefinition, type ScheduledOccurrence } from '../../shared/scheduled-tasks'

const pendingByApi = new WeakMap<ElectronAPI, Map<string, Map<string, PendingScheduledCreation>>>()
const emptySubscribe = () => () => {}
const initialSnapshot = () => initialScheduledTaskState

export const scheduledSaveTarget = (requestId: string, definitionId?: string): string => definitionId ?? `draft:${requestId}`

export function useScheduledTasks(api: ElectronAPI = window.electronAPI, scopeKey?: string, enabled = true) {
  const [binding, setBinding] = useState<{ api: ElectronAPI; scopeKey?: string; client: ScheduledTaskClient } | null>(null)
  const client = enabled && binding?.api === api && binding.scopeKey === scopeKey ? binding.client : null
  useEffect(() => {
    if (!enabled) return
    let pending = new Map<string, PendingScheduledCreation>()
    if (scopeKey) {
      let scopes = pendingByApi.get(api)
      if (!scopes) { scopes = new Map(); pendingByApi.set(api, scopes) }
      const existing = scopes.get(scopeKey)
      if (existing) pending = existing
      else scopes.set(scopeKey, pending)
    }
    const active = new ScheduledTaskClient(() => api.listScheduledTasks(), pending)
    setBinding({ api, scopeKey, client: active })
    let disposed = false
    let refreshing = false
    let refreshQueued = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const refresh = async () => {
      if (disposed || document.hidden) return
      if (refreshing) { refreshQueued = true; return }
      if (timer) clearTimeout(timer)
      refreshing = true
      try {
        do {
          refreshQueued = false
          await active.refresh()
        } while (refreshQueued && !disposed && !document.hidden)
      }
      finally {
        refreshing = false
        if (!disposed) timer = setTimeout(() => { void refresh() }, 3000)
      }
    }
    const visible = () => { if (!document.hidden) void refresh() }
    const unsubscribe = api.onScheduledCreationsChanged?.(() => { void refresh() })
    document.addEventListener('visibilitychange', visible)
    void refresh()
    return () => {
      disposed = true
      if (timer) clearTimeout(timer)
      document.removeEventListener('visibilitychange', visible)
      unsubscribe?.()
      active.dispose()
    }
  }, [api, scopeKey, enabled])
  const state = useSyncExternalStore(client?.subscribe ?? emptySubscribe, client?.getSnapshot ?? initialSnapshot)
  const parsed = async (operation: () => ReturnType<ElectronAPI['createScheduledTask']>) => {
    const result = await operation()
    if (!result.success) return result
    const data = scheduledDefinitionSchema.parse(result.data)
    client?.acceptDefinition(data)
    return { ...result, data }
  }
  return {
    ...state,
    submitCreation: (request: ScheduledCreationRequest) => client?.submitCreation(request, value => api.submitScheduledCreation(value)),
    cancelCreation: (creation: ScheduledCreation) => client?.cancelCreation(creation, () => api.cancelScheduledCreation({ id: creation.id, expectedRevision: creation.revision })),
    deleteCreation: (creation: ScheduledCreation) => client?.deleteCreation(creation, () => api.deleteScheduledCreation({ id: creation.id, expectedRevision: creation.revision })),
    interpretTime: async (input: ScheduleTimeRequest) => {
      const result = await api.interpretScheduleTime(input)
      if (!result.success) throw new Error(result.error?.message || '时间解析失败，请稍后重试。')
      const parsed = scheduleTimeResultSchema.safeParse(result.data)
      if (!parsed.success) throw new Error('时间解析结果无效，请重新描述。')
      return parsed.data
    },
    refresh: () => client?.refresh(true),
    save: (requestId: string, input: ScheduleInput, definition?: ScheduledDefinition) => client?.command(() => parsed(() => definition
      ? api.editScheduledTask({ id: definition.id, expectedRevision: definition.revision, input })
      : api.createScheduledTask({ requestId, input })), { id: scheduledSaveTarget(requestId, definition?.id), action: 'save' }),
    plan: (definition: ScheduledDefinition) => client?.command(() => parsed(() => api.planScheduledTask({ id: definition.id, expectedRevision: definition.revision })), { id: definition.id, action: 'plan' }),
    confirm: (definition: ScheduledDefinition) => client?.command(() => parsed(() => api.confirmScheduledTask({ id: definition.id, expectedRevision: definition.revision })), { id: definition.id, action: 'enable' }),
    pause: (definition: ScheduledDefinition) => client?.command(() => parsed(() => api.pauseScheduledTask({ id: definition.id, expectedRevision: definition.revision })), { id: definition.id, action: 'pause' }),
    archive: (definition: ScheduledDefinition) => client?.command(() => parsed(() => api.deleteScheduledTask({ id: definition.id, expectedRevision: definition.revision })), { id: definition.id, action: 'delete', reportError: false }),
    check: (run: ScheduledOccurrence) => client?.command(() => api.checkScheduledRun(run.id), { id: run.definitionId, action: 'run' }),
    retry: (run: ScheduledOccurrence) => client?.command(async () => {
      const result = await api.retryFailedScheduledRun(run.id)
      return result.success ? { ...result, data: scheduledRetryResultSchema.parse(result.data) } : result
    }, { id: run.definitionId, action: 'run', reportError: false }),
    runNow: (definition: ScheduledDefinition, requestId: string) => client?.command(async () => {
      const result = await api.runScheduledTaskNow({ id: definition.id, requestId, expectedRevision: definition.revision,
        expectedRequirementsRevision: definition.outputRequirementsRevision ?? 0 })
      return result.success ? { ...result, data: scheduledRetryResultSchema.parse(result.data) } : result
    }, { id: definition.id, action: 'run', reportError: false }),
    cancel: (run: ScheduledOccurrence) => client?.command(() => api.cancelScheduledRun(run.id), { id: run.definitionId, action: 'run' }),
    resume: () => client?.command(() => api.resumeScheduledTasks()),
  }
}
export type ScheduledTasksModel = ReturnType<typeof useScheduledTasks>
