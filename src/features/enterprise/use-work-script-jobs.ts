import { useEffect, useState } from 'react'
import type { ScriptJobView } from '../../shared/script-jobs'

const empty: readonly ScriptJobView[] = []

export function useWorkScriptJobs(scope: string, ready: boolean): readonly ScriptJobView[] {
  const [snapshot, setSnapshot] = useState<{ scope: string; jobs: readonly ScriptJobView[] }>()
  useEffect(() => {
    const api = window.electronAPI
    if (!ready || !api?.listScriptJobs || !api.onScriptJobsChanged) return
    let active = true, reading = false, pending = false
    const load = async () => {
      if (!active) return
      if (reading) { pending = true; return }
      reading = true
      try {
        const response = await api.listScriptJobs!()
        if (active && response.success && response.jobs) setSnapshot({ scope, jobs: response.jobs })
      } catch { /* Keep the last known snapshot; a failed read does not mark jobs complete. */ }
      finally {
        reading = false
        if (pending) { pending = false; void load() }
      }
    }
    const unsubscribe = api.onScriptJobsChanged(() => { void load() })
    void load()
    return () => { active = false; unsubscribe() }
  }, [scope, ready])
  return ready && snapshot?.scope === scope ? snapshot.jobs : empty
}
