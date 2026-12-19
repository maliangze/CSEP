import { createRequire } from 'node:module'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import type { Browser } from 'playwright-core'
import { z } from 'zod'
import { workspaceExtension } from './pi-workspace-extension'
import type { BrowserPageAction, BrowserWorkspacePage } from '../../domain/browser-workspace'

const localRequire = createRequire(import.meta.url)
const response = z.object({ isError: z.boolean().optional(), content: z.array(z.union([
  z.object({ type: z.literal('text'), text: z.string() }),
  z.object({ type: z.literal('image'), mimeType: z.literal('image/png'), data: z.string() }),
])) })
type Action = 'navigate' | 'navigate_back' | 'snapshot' | 'click' | 'type' | 'fill_form' |
  'select_option' | 'press_key' | 'wait_for' | 'take_screenshot'

export interface WorkspaceMcp {
  suspend?(): boolean
  resume?(signal: AbortSignal): boolean
  visualSnapshot(): Promise<Buffer>
  extension(input: Extract<BrowserPageAction, { action: 'scroll' | 'extract' }>): Promise<unknown>
  call(action: Action, input?: Record<string, unknown>): Promise<z.output<typeof response>['content']>
  close(): Promise<void>
}

// The host detaches the previous operation's signal and blocks CDP between calls.
export async function openWorkspaceMcp(host: BrowserWorkspacePage, signal: AbortSignal): Promise<WorkspaceMcp> {
  const { createConnection } = localRequire('@playwright/mcp') as typeof import('@playwright/mcp')
  const engine = createRequire(localRequire.resolve('@playwright/mcp/package.json'))('playwright-core') as typeof import('playwright-core')
  const outputDir = await mkdtemp(join(tmpdir(), 'csep-page-'))
  const client = new Client({ name: 'sep-client', version: '0.1.0' })
  let browser: Browser | undefined
  let server: Awaited<ReturnType<typeof createConnection>> | undefined
  let connection: ReturnType<BrowserWorkspacePage['connect']> | undefined
  async function close() {
    connection?.close()
    await Promise.allSettled([client.close(), server?.close(), browser?.close()])
    await rm(outputDir, { recursive: true, force: true, maxRetries: 3 })
  }
  try {
    connection = host.connect(signal)
    browser = await engine.chromium.connectOverCDP(connection, { noDefaults: true, timeout: 6000 })
    const [context] = browser.contexts()
    const pages = context?.pages()
    if (pages?.length !== 1) throw new Error('Expected exactly one embedded page')
    const page = pages[0]
    server = await createConnection({ browser: { isolated: false }, snapshot: { mode: 'none' },
      outputDir, codegen: 'none', webmcp: false, timeouts: { navigation: 18_000, action: 5_000, settle: 80 },
    }, async () => context as unknown as Awaited<ReturnType<NonNullable<Parameters<typeof createConnection>[1]>>>)
    const [local, remote] = InMemoryTransport.createLinkedPair()
    await server.connect(remote)
    await client.connect(local)
    return {
      close,
      suspend: () => browser?.isConnected() === true && connection?.suspend?.() === true,
      resume(next) {
        if (!browser?.isConnected() || page.isClosed() || !connection?.resume?.(next)) return false
        signal = next
        return true
      },
      async visualSnapshot() {
        signal.throwIfAborted()
        // Refuse visible authentication and payment challenges before capturing pixels.
        const protectedFields = page.locator('input[type=password]:visible, [autocomplete~="one-time-code" i]:visible, ' +
          '[autocomplete^="cc-" i]:visible, [id*="captcha" i]:visible, [class*="captcha" i]:visible, [alt*="验证码"]:visible, [alt*="登录二维码"]:visible')
        if (await protectedFields.count() || await page.getByText(/扫码登录|扫码支付|验证码|人机验证|scan (?:the )?qr code to (?:log|sign) in|verify you are human/i).first().isVisible()) {
          throw new Error('Protected browser view')
        }
        signal.throwIfAborted()
        // Fixed viewport only. Keep pixels in memory and mask editable and embedded content.
        return page.screenshot({
          type: 'jpeg', quality: 85, scale: 'css', fullPage: false, timeout: 5_000,
          mask: [page.locator('input, textarea, select, [contenteditable], [role=textbox], iframe, frame, object, embed')],
          maskColor: '#303030',
        })
      },
      async extension(input) {
        signal.throwIfAborted()
        const result = response.parse(await client.callTool({ name: 'browser_evaluate',
          arguments: { function: workspaceExtension(input) } }, undefined, { signal }))
        const block = result.content.find(item => item.type === 'text')
        if (result.isError || !block) throw new Error('Page operation failed')
        const payload = block.text.split('### Result\n')[1]?.split('\n### ')[0]
        if (!payload) throw new Error('Missing result')
        return JSON.parse(payload) as unknown
      },
      async call(action, input = {}) {
        signal.throwIfAborted()
        const result = response.parse(await client.callTool({ name: 'browser_' + action, arguments: input }, undefined, { signal }))
        if (result.isError) throw new Error('Playwright operation failed')
        return result.content
      },
    }
  } catch (error) {
    await close()
    throw error
  }
}

/** One suspended connection at most. Called only by the workspace's serial tool queue. */
export class WorkspaceMcpSession {
  private idle?: { mcp: WorkspaceMcp; id: number; revision: number; control: number; timer: NodeJS.Timeout }
  private active?: { mcp: WorkspaceMcp; id: number }
  constructor(private readonly connect: typeof openWorkspaceMcp) {}

  async acquire(page: BrowserWorkspacePage, signal: AbortSignal, control: number | undefined,
    timing: { connectMs: number; connections: number; reuses: number }): Promise<WorkspaceMcp> {
    signal.throwIfAborted()
    if (this.active?.id === page.id) return this.active.mcp
    const start = Date.now()
    try {
      const idle = this.idle
      if (idle && idle.id === page.id && idle.revision === page.revision && idle.control === control &&
          idle.mcp.resume?.(signal)) {
        clearTimeout(idle.timer)
        this.idle = undefined
        this.active = idle
        timing.reuses++
        return idle.mcp
      }
      await this.reset()
      signal.throwIfAborted()
      timing.connections++
      const mcp = await this.connect(page, signal)
      this.active = { mcp, id: page.id }
      signal.throwIfAborted()
      return mcp
    } finally { timing.connectMs += Date.now() - start }
  }

  async finish(page: BrowserWorkspacePage | undefined, control: number | undefined): Promise<void> {
    if (!this.active) return
    const { id, mcp } = this.active
    if (control === undefined || !page || page.id !== id || !mcp.suspend?.()) return this.reset()
    this.active = undefined
    const timer = setTimeout(() => { void this.clearIdle() }, 45_000)
    timer.unref()
    this.idle = { id, revision: page.revision, control, mcp, timer }
  }

  async clearIdle(): Promise<void> {
    const idle = this.idle
    this.idle = undefined
    if (!idle) return
    clearTimeout(idle.timer)
    await idle.mcp.close().catch(() => undefined)
  }

  async reset(): Promise<void> {
    const active = this.active
    this.active = undefined
    await this.clearIdle()
    await active?.mcp.close().catch(() => undefined)
  }
}
