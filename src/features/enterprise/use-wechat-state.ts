import { useEffect, useState } from 'react'
import type { WechatConnectorState } from '../../shared/wechat-connector'

export function useWechatState() {
  const available = typeof window !== 'undefined' && typeof window.electronAPI?.getWechatState === 'function'
  const [state, setState] = useState<WechatConnectorState>({ status: 'loading' })
  const [revision, setRevision] = useState(0)

  useEffect(() => {
    if (!available) return
    let closed = false
    let timer: ReturnType<typeof setTimeout>
    const read = async () => {
      try {
        const result = await window.electronAPI.getWechatState()
        if (!closed) setState(result.success && result.data ? result.data : { status: 'error' })
      } catch { if (!closed) setState({ status: 'error' }) }
      if (!closed) timer = setTimeout(() => { void read() }, 1500)
    }
    void read()
    return () => { closed = true; clearTimeout(timer) }
  }, [available, revision])

  return { available, state, refresh(next: WechatConnectorState) { setState(next); setRevision(value => value + 1) } }
}
