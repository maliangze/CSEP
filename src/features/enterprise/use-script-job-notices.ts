import { useEffect, useState } from 'react'
import type { LocalWorkNotice } from '../../components/enterprise/NotificationCenter'
import { scriptJobNotice } from '../../shared/script-jobs'
import type { WorkItem } from './types'

export function useScriptJobNotices(scope: string, works: readonly WorkItem[], visibleWork: string | undefined, openWork: (id: string) => void): LocalWorkNotice[] {
  const [seen, setSeen] = useState<{ scope: string; ids: string[] }>()
  const current = seen?.scope === scope ? seen.ids : []
  const candidates = works.flatMap(work => (work.scriptJobs ?? []).flatMap(job => {
    const description = scriptJobNotice(job)
    const awaiting = job.collection === 'awaiting-approval'
    return description ? [{ id: awaiting ? `${job.jobId}:approval` : job.jobId, taskId: work.id, title: work.title, description,
      at: job.endedAt ?? job.handedOffAt ?? job.createdAt }] : []
  })).sort((a, b) => b.at - a.at).slice(0, 128)
  const displayed = candidates.filter(notice => notice.taskId === visibleWork && !current.includes(notice.id))
  const displayedKey = JSON.stringify(displayed.map(notice => notice.id))
  useEffect(() => {
    const ids = JSON.parse(displayedKey) as string[]
    if (ids.length) setSeen(previous => ({ scope, ids: [...new Set([...ids, ...(previous?.scope === scope ? previous.ids : [])])].slice(0, 256) }))
  }, [scope, displayedKey])
  return candidates.filter(notice => notice.taskId !== visibleWork && !current.includes(notice.id)).map(notice => {
    const dismiss = () => setSeen(previous => ({ scope, ids: [notice.id, ...(previous?.scope === scope ? previous.ids : [])].slice(0, 256) }))
    return { ...notice, dismiss, open: () => { openWork(notice.taskId); dismiss() } }
  })
}
