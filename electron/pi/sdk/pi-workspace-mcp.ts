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
  visualSnapshot(): Promise<Buffer>
  extension(input: Extract<BrowserPageAction, { action: 'scroll' | 'extract' }>): Promise<unknown>
  references(content: z.output<typeof response>['content'], paths: string[]): Promise<Map<string, number>>
  call(action: Action, input?: Record<string, unknown>): Promise<z.output<typeof response>['content']>
  close(): Promise<void>
}

// One transport per authorized operation. The Electron page and its profile outlive the connection.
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
      outputDir, codegen: 'none', webmcp: false, timeouts: { navigation: 18_000, action: 5_000 },
    }, async () => context as unknown as Awaited<ReturnType<NonNullable<Parameters<typeof createConnection>[1]>>>)
    const [local, remote] = InMemoryTransport.createLinkedPair()
    await server.connect(remote)
    await client.connect(local)
    return {
      close,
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
      async references(content, paths) {
        const text = content.filter(item => item.type === 'text').map(item => item.text).join('\n')
        const refs = [...new Set(Array.from(text.matchAll(/^\s*- (?:button|link|textbox|searchbox|combobox|checkbox|radio|tab|spinbutton|slider|listbox|switch|menuitem|generic)\b.*?\[ref=(e[1-9]\d{0,4})\]/gm), match => match[1]))].slice(0, 500)
        const result = new Map<string, number>()
        while (refs.length && result.size < paths.length) {
          signal.throwIfAborted()
          await Promise.all(refs.splice(0, 16).map(async ref => {
            const locator = page.locator('aria-ref=' + ref)
            const path = await locator.evaluate(element => {
              type Node = { parentElement: Node | null; previousElementSibling: Node | null }
              const parts = []
              for (let node: Node | null = element as unknown as Node; node; node = node.parentElement) {
                let index = 1
                for (let sibling = node.previousElementSibling; sibling; sibling = sibling.previousElementSibling) index++
                parts.unshift(':nth-child(' + index + ')')
              }
              return parts.join(' > ')
            }, undefined, { timeout: 600 }).catch(() => '')
            const index = paths.indexOf(path)
            if (index >= 0 && await locator.and(page.locator('css=' + paths[index])).count() === 1) result.set(ref, index)
          }))
        }
        return result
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
