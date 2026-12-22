import type { BrowserWorkspaceAgent, BrowserWorkspacePage } from '../../domain/browser-workspace'
import { createEmbeddedBrowserRuntime } from './pi-browser-workspace'

const name = (action: string) => `mcp__playwright__browser_${action}`

export function browserWorkspaceFixture(visualSnapshot: () => Promise<Buffer> = async () => Buffer.from([0xff, 0xd8, 0xff, 0xd9]),
  allowsPage: (url: string) => boolean = () => true, vision = true, extract: () => Promise<unknown> = async () => ({ found: false }),
  scheduled?: import('../../domain/connectors').ScheduledToolExecution) {
  let activeId = 1
  let url = 'https://example.com/current'
  let revision = 1
  let clicks = 0
  let handoff = false
  let paused = false
  let controlRevision = 0
  const page: BrowserWorkspacePage = {
    get id() { return activeId },
    get url() { return url },
    get revision() { return revision },
    status: 200, error: null,
    async navigate(next) { url = next; revision++ },
    connect() { throw new Error('Mock connection only') },
    async inspect(input) {
      if (input.action === 'authentication') return false
      if (input.action === 'verify') return 'button'
      return { text: 'Example data', limited: false, controls: [{ ref: 'e1', path: 'button', role: 'button', label: 'Next' }] }
    },
  }
  const tab = (id: number) => ({ id, title: 'Example', url, loading: false, error: null, canGoBack: false, canGoForward: false, zoomPercent: 100 })
  const workspace: BrowserWorkspaceAgent = {
    async beginOperation(signal) {
      return { signal, finish() {} }
    },
    navigationError: raw => allowsPage(raw) ? undefined : '浏览器工作区只允许打开公网 HTTPS 网页。',
    state: () => ({ revision: 0, activeId, reveal: 0, handoff, paused, controlRevision, tabs: [tab(1), tab(2)] }),
    current: () => page,
    open: () => page,
    select: id => { activeId = id },
    close() {},
    reveal: value => { handoff = value },
    conceal() {},
    finishHandoff: () => { handoff = false },
    release() {},
  }
  let failClick: number | undefined
  const runtime = createEmbeddedBrowserRuntime(workspace, async () => true, { path: 'C:/fixture', taskId: 'task' }, async () => ({
    async call(action) {
      if (action === 'click' && ++clicks === failClick) throw new Error('lost acknowledgement')
      return []
    },
    visualSnapshot,
    extension: extract,
    async close() {},
  }), scheduled)
  const prepare = (action: string, id: string, input: Record<string, unknown> = {}) => runtime.prepareBrowserCall!(name(action), id, input, { vision })
  const execute = (action: string, id: string, input: Record<string, unknown> = {}) =>
    runtime.tools.find(tool => tool.name === name(action))!.execute(id, input, undefined)
  return { runtime, workspace, prepare, execute, clicks: () => clicks,
    loseClickReceipt: (index: number) => { failClick = index },
    changeAddress: (next: string) => { url = next },
    advanceDocument: () => { revision++ },
    pause: () => { paused = true; controlRevision++ },
    resume: () => { paused = false; controlRevision++ } }
}
