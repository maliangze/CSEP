import { useEffect, useState } from 'react'
import { correctionLabels, type CorrectionReason } from '../../../shared/scheduled-creation'

export function CreationProgress({ label, startedAt, reason }: { label: string; startedAt?: number; reason?: CorrectionReason }) {
  const [now, setNow] = useState(Date.now)
  useEffect(() => {
    if (startedAt == null) return
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [startedAt])
  return <>{label}{reason && '，' + correctionLabels[reason]}{startedAt != null && '，已等待 ' + Math.max(0, Math.floor((now - startedAt) / 1000)) + ' 秒'}</>
}
