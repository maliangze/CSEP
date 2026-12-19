import { Copy, ScanText, Scissors, ClipboardPaste } from 'lucide-react'
import { forwardRef, Fragment, useCallback, useLayoutEffect, useRef, useState, type KeyboardEvent, type MouseEvent, type TextareaHTMLAttributes } from 'react'
import type { FileMention } from '../../../shared/file-mention'
import { useContentCopy } from '../../ContentCopyMenu'
import './file-mention-picker.css'

interface Props extends TextareaHTMLAttributes<HTMLTextAreaElement> {
  value: string
  mention: { marks: readonly FileMention[] }
}

const textMetrics = ['font-family', 'font-size', 'font-weight', 'font-style', 'font-stretch', 'font-variant',
  'font-kerning', 'font-feature-settings', 'line-height', 'letter-spacing', 'word-spacing', 'text-align', 'text-indent',
  'text-transform', 'direction', 'tab-size', 'white-space', 'overflow-wrap', 'word-break', 'padding', 'color']

export const FileMentionEditor = forwardRef<HTMLTextAreaElement, Props>(function FileMentionEditor(
  { mention, value, onScroll, onCompositionStart, onCompositionEnd, onContextMenu, onKeyDown, ...props }, ref,
) {
  const input = useRef<HTMLTextAreaElement | null>(null)
  const mirror = useRef<HTMLDivElement>(null)
  const [composing, setComposing] = useState(false)
  const { showMenu, menu } = useContentCopy('编辑文本')
  const setInput = useCallback((element: HTMLTextAreaElement | null) => {
    input.current = element
    if (typeof ref === 'function') ref(element)
    else if (ref) ref.current = element
  }, [ref])

  const marks = [...mention.marks].sort((a, b) => a.start - b.start)
  const highlighted = marks.length > 0 && !composing
  const syncScroll = useCallback(() => {
    if (!input.current || !mirror.current) return
    mirror.current.scrollTop = input.current.scrollTop
    mirror.current.scrollLeft = input.current.scrollLeft
  }, [])
  const syncLayout = useCallback(() => {
    const editor = input.current, layer = mirror.current
    if (!editor || !layer) return
    const style = getComputedStyle(editor)
    for (const property of textMetrics) layer.style.setProperty(property, style.getPropertyValue(property))
    // Fit the native text viewport, excluding borders and any visible scrollbar.
    layer.style.inset = `${editor.clientTop}px ${editor.offsetWidth - editor.clientWidth - editor.clientLeft}px ${editor.offsetHeight - editor.clientHeight - editor.clientTop}px ${editor.clientLeft}px`
    syncScroll()
    layer.dataset.ready = ''
  }, [syncScroll])
  useLayoutEffect(() => { syncLayout() })
  useLayoutEffect(() => {
    if (!highlighted || !input.current) return
    const observer = new ResizeObserver(syncLayout)
    observer.observe(input.current)
    return () => observer.disconnect()
  }, [highlighted, syncLayout])

  const openEditMenu = (event: MouseEvent<HTMLTextAreaElement> | KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.defaultPrevented || composing || ('key' in event && event.nativeEvent.isComposing)) return
    if ('key' in event && event.key !== 'ContextMenu' && !(event.shiftKey && event.key === 'F10')) return
    const editor = event.currentTarget
    const selected = editor.value.slice(editor.selectionStart, editor.selectionEnd)
    const noSelection = selected ? undefined : '请先选择文本'
    const readOnly = editor.readOnly ? '输入框为只读' : undefined
    showMenu(event, [
      { label: '剪切', icon: Scissors, disabledReason: readOnly ?? noSelection, run: async () => {
        if (!editor.readOnly && !editor.disabled && editor.ownerDocument.activeElement === editor &&
            !editor.ownerDocument.execCommand('cut')) throw new Error('Cut failed')
      } },
      { label: '复制', icon: Copy, disabledReason: noSelection, run: () => navigator.clipboard.writeText(selected) },
      { label: '粘贴', icon: ClipboardPaste, disabledReason: readOnly, run: async () => {
        if (editor.readOnly || editor.disabled || editor.ownerDocument.activeElement !== editor) return
        // Paste through Chromium so the existing trusted paste listener can import attachments.
        const result = await window.electronAPI?.pasteIntoFocusedEditor()
        if (!result?.success) throw new Error('Paste failed')
      } },
      { label: '全选', icon: ScanText, separator: true, disabledReason: editor.value ? undefined : '输入框为空',
        run: async () => { editor.select() } },
    ])
  }

  let end = 0
  return <div className="ent-file-mention-editor">
    <textarea {...props} ref={setInput} value={value}
      onContextMenu={event => { onContextMenu?.(event); openEditMenu(event) }}
      onKeyDown={event => { onKeyDown?.(event); openEditMenu(event) }}
      onScroll={event => { syncScroll(); onScroll?.(event) }}
      onCompositionStart={event => { setComposing(true); onCompositionStart?.(event) }}
      onCompositionEnd={event => { setComposing(false); onCompositionEnd?.(event) }} />
    {highlighted && <div className="ent-file-mention-mirror" ref={mirror} aria-hidden="true">
      {marks.map(mark => {
        const before = value.slice(end, mark.start)
        end = mark.end
        return <Fragment key={mark.start}>{before}<span className="ent-file-mention-highlight">{value.slice(mark.start, end)}</span></Fragment>
      })}{value.slice(end)}{value.endsWith('\n') && '\u200b'}
    </div>}
    {menu}
  </div>
})
