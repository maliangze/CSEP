import { CalendarClock } from 'lucide-react'
import { useEffect, useState } from 'react'
import type { EnterpriseWorkspace } from '../../features/enterprise/useEnterpriseWorkspace'
import { useScheduledTasks } from '../../features/enterprise/use-scheduled-tasks'
import { ScheduledTaskEditor } from '../../components/enterprise/scheduled/ScheduledTaskEditor'
import { ScheduledTaskHome } from '../../components/enterprise/scheduled/ScheduledTaskHome'
import { WorkScheduleDialog } from '../../components/enterprise/scheduled/WorkScheduleDialog'
import { ownsScheduledDefinition } from '../../shared/scheduled-creation'

export function ScheduledTasksPage({ workspace, scopeKey }: { workspace: EnterpriseWorkspace; scopeKey?: string }) {
  return <ScopedScheduledTasksPage key={scopeKey ?? 'local'} workspace={workspace} scopeKey={scopeKey} />
}

function ScopedScheduledTasksPage({ workspace, scopeKey }: { workspace: EnterpriseWorkspace; scopeKey?: string }) {
  const model = useScheduledTasks(undefined, scopeKey)
  const [defaultDirectory, setDefaultDirectory] = useState('')
  useEffect(() => {
    let request = 0
    const load = async () => {
      const current = ++request
      const path = await window.electronAPI.prepareDefaultWorkspaceDirectory().then(result => result.success && typeof result.path === 'string' ? result.path : '', () => '')
      if (current === request) setDefaultDirectory(path)
    }
    void load()
    window.addEventListener('default-workspace-directory-changed', load)
    return () => { ++request; window.removeEventListener('default-workspace-directory-changed', load) }
  }, [])
  const route = workspace.route.name === 'scheduled' ? workspace.route : { name: 'scheduled' as const }
  const definition = model.data?.definitions.find(item => item.id === route.taskId)
  const editor = route.view === 'new' || (route.view === 'edit' && !model.data?.creations?.some(item => ownsScheduledDefinition(item, route.taskId)))
  const create = () => workspace.navigate({ name: 'scheduled', view: 'new' })

  return <div className="ent-page ent-scheduled ent-sch-home-page" aria-busy={model.busy}>
    {model.error ? <div className="ent-sch-notice error" role="alert"><span>{model.error}</span><button className="ent-btn sm" type="button" onClick={() => void model.refresh()} disabled={model.busy}>重新加载</button></div> : null}
    {model.data && model.data.schedulerState !== 'running' ? <div className="ent-sch-notice" role="status"><span>本地调度已停止。请检查登录、存储和已有执行记录后恢复。</span><button type="button" className="ent-btn sm" disabled={model.busy} onClick={() => void model.resume()}>恢复调度</button></div> : null}
    {model.loading ? <p role="status">正在读取定时任务…</p> : !model.data ? <div className="ent-sch-empty"><CalendarClock size={32} /><h2>暂时无法读取任务</h2><p>请重新加载。现有记录不会被覆盖或重新创建。</p></div> : null}
    {model.data && <ScheduledTaskHome workspace={workspace} model={model} selectedDefinition={definition} defaultDirectory={defaultDirectory} onCreate={create} />}
    {editor && model.data && (route.view === 'new' || definition) ? definition?.plan?.kind === 'arrangement' && definition.plan.source
      ? <WorkScheduleDialog key={definition.id} definition={definition} scopeKey={scopeKey ?? 'local'}
        onClose={() => workspace.replaceRoute(route.returnToBoard ? { name: 'scheduled' } : { name: 'scheduled', taskId: definition.id, view: 'configuration' })}
        onCreated={saved => { void model.refresh(); workspace.replaceRoute(route.returnToBoard ? { name: 'scheduled' } : { name: 'scheduled', taskId: saved.id, view: 'configuration' }) }} />
      : <ScheduledTaskEditor key={route.taskId ?? 'new'} definition={route.view === 'edit' ? definition : undefined} workspace={workspace} model={model} defaultDirectory={defaultDirectory} openDataRange={route.editSection === 'data-range'}
        onClose={route.returnToBoard ? () => workspace.replaceRoute({ name: 'scheduled' }) : undefined}
        onSaved={route.returnToBoard ? () => workspace.replaceRoute({ name: 'scheduled' }) : undefined} /> : null}
  </div>
}
