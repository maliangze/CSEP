import { useEffect, useRef, useState } from 'react'
import { useResultFilePreview } from '../../features/enterprise/use-result-file-preview'
import type { ResultFileRequest } from '../../shared/result-files'

const metadataTimeoutMs = 10_000

function ReadVideoDetails({ request, onRead }: { request: ResultFileRequest; onRead: (details: string) => void }) {
  const { preview, error } = useResultFilePreview(request)

  useEffect(() => {
    const timeout = window.setTimeout(() => onRead(''), metadataTimeoutMs)
    return () => window.clearTimeout(timeout)
  }, [onRead])

  useEffect(() => {
    if (error || (preview && preview.kind !== 'video')) { onRead(''); return }
    if (!preview) return

    const video = document.createElement('video')
    video.preload = 'metadata'
    video.onloadedmetadata = () => {
      const { duration, videoWidth, videoHeight } = video
      const time = Number.isFinite(duration) && duration > 0
        ? duration < 0.001 ? '<0.001秒' : `${Number(duration.toFixed(3))}秒`
        : ''
      const resolution = videoWidth > 0 && videoHeight > 0 ? `${videoWidth}×${videoHeight}` : ''
      onRead([time, resolution].filter(Boolean).join(' · '))
    }
    video.onerror = () => onRead('')
    video.src = preview.url
    return () => {
      video.onloadedmetadata = null
      video.onerror = null
      video.removeAttribute('src')
      video.load()
    }
  }, [preview, error, onRead])

  return null
}

export function ResultFileVideoDetails({ fileType, request }: { fileType: string; request: ResultFileRequest }) {
  const label = useRef<HTMLElement>(null)
  const [inView, setInView] = useState(false)
  const [details, setDetails] = useState<string | null>(null)

  useEffect(() => {
    if (!label.current || details !== null) return
    const observer = new IntersectionObserver(([entry]) => setInView(entry.isIntersecting))
    observer.observe(label.current)
    return () => observer.disconnect()
  }, [details])

  return <small ref={label}>{details ? `${fileType} · ${details}` : fileType}
    {inView && details === null ? <ReadVideoDetails request={request} onRead={setDetails} /> : null}
  </small>
}
