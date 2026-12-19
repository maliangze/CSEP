import type { WebContents } from 'electron'
import type { BrowserPageTransport } from '../domain/browser-workspace'

// CDP uses JSON-RPC error codes, independent of the renderer IPC response format.
const commandError = { code: -32000, message: 'Workspace page command unavailable' }

// Expose one page as the only target of a virtual browser. Never forward browser-wide
// discovery, attachment, storage, window or process commands to Electron.
export function connectWorkspacePage(contents: WebContents, signal: AbortSignal, assertActive: () => void): BrowserPageTransport {
  signal.throwIfAborted()
  assertActive()
  const client = contents.debugger
  if (client.isAttached()) throw new Error('Page debugger is busy')
  client.attach('1.3')
  const sessionId = 'workspace-page'
  const targetInfo = { targetId: String(contents.id), type: 'page', title: '', url: contents.getURL() || 'about:blank',
    attached: true, canAccessOpener: false, browserContextId: 'workspace' }
  let closed = false
  const emit = (value: object) => { if (!closed) transport.onmessage?.(value) }
  const message = (_: Electron.Event, method: string, params: object, child?: string) => {
    if (!child && !method.startsWith('Target.')) emit({ sessionId, method, params })
  }
  const detach = () => close(false)
  const abort = () => close(true)
  function close(owned: boolean) {
    if (closed) return
    closed = true
    signal.removeEventListener('abort', abort)
    client.off('message', message)
    client.off('detach', detach)
    contents.off('destroyed', detach)
    if (owned && !contents.isDestroyed() && client.isAttached()) client.detach()
    transport.onclose?.()
  }
  async function dispatch(method: string, params: object, session?: string): Promise<unknown> {
    if (closed) throw new Error('Disconnected')
    assertActive()
    if (!session) {
      if (method === 'Browser.getVersion') return client.sendCommand(method)
      if (method === 'Target.setAutoAttach') {
        const { frameTree } = await client.sendCommand('Page.getFrameTree')
        targetInfo.targetId = frameTree.frame.id
        emit({ method: 'Target.attachedToTarget', params: { sessionId, targetInfo, waitingForDebugger: false } })
        return {}
      }
      if (method === 'Target.getTargetInfo') return { targetInfo }
      throw new Error('Browser command denied')
    }
    if (session !== sessionId) throw new Error('Unknown page')
    if (method === 'Target.setAutoAttach') return {}
    if (!/^(Page|Network|Runtime|DOM|Log|Input|Emulation|Accessibility|Performance|Inspector)\./.test(method) ||
        /Cookie|BrowserCache|FileInput|DownloadBehavior|addBinding|Page\.close/i.test(method)) throw new Error('Command denied')
    return client.sendCommand(method, params)
  }
  const transport: BrowserPageTransport = {
    send(raw) {
      const { id, method, params = {}, sessionId } = raw as { id: number; method: string; params?: object; sessionId?: string }
      void dispatch(method, params, sessionId).then(
        result => emit({ id, sessionId, result }),
        () => emit({ id, sessionId, error: commandError }),
      )
    },
    close: abort,
  }
  signal.addEventListener('abort', abort, { once: true })
  client.on('message', message)
  client.on('detach', detach)
  contents.once('destroyed', detach)
  return transport
}
