import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { z } from 'zod'
import { BrowserWorkspaceActionDenied } from '../../domain/browser-workspace'

const cell = z.string().max(8192)
const count = z.number().int().positive().max(10_000)
const tablePage = z.object({
  headers: z.array(cell).min(1).max(64),
  rows: z.array(z.array(cell).min(1).max(64)).min(1).max(500),
  current: count.optional(), range: z.tuple([count, count, count]).optional(),
  next: z.number().int().min(0).max(179).optional(),
})
const readyPage = tablePage.extend({
  path: z.string().max(4096).regex(/^:root(?: > :nth-child\([1-9]\d*\))+$/),
})

export interface TableProgress {
  page: number
  attempts: number
  verifiedPages: number
  verifiedRows: number
  stage: 'read' | 'validate' | 'prepare' | 'click' | 'confirm' | 'complete'
  waits: number
  refreshes: number
  lostReceipts: number
}

// Only accept a path produced by the isolated world for the same stable page.
export async function prepareTableAdvance(expected: z.output<typeof tablePage>, read: () => Promise<unknown>,
  check: () => Promise<void>, signal: AbortSignal, progress: TableProgress): Promise<string> {
  const until = Date.now() + 2000
  do {
    await check()
    const value = await read()
    if (value && typeof value === 'object' && 'blocked' in value) {
      throw new BrowserWorkspaceActionDenied('分页控件可能触发业务操作，已停止采集。')
    }
    const ready = readyPage.safeParse(value).data
    if (ready && ready.next !== undefined) {
      const { path, ...view } = ready
      if (JSON.stringify(view) === JSON.stringify(expected)) return path
      throw new BrowserWorkspaceActionDenied('翻页前表格内容或分页控件发生变化，已停止采集。')
    }
    progress.waits++
    await delay(100, undefined, { signal })
  } while (Date.now() < until)
  throw new BrowserWorkspaceActionDenied('下一页按钮被遮挡、不可用或页面仍在加载，未点击。')
}
export const collectionInput = z.object({
  table: z.string().trim().min(1).max(300).optional(),
  pager: z.string().trim().min(1).max(300).optional(),
  maxPages: z.number().int().min(1).max(50).optional(),
  expectedRows: count, keyColumn: z.number().int().min(1).max(64).optional(),
}).strict()

export async function collectTable(input: z.output<typeof collectionInput>, inputs: Map<string, Buffer>,
  read: (page: number) => Promise<unknown>, advance: (view: z.output<typeof tablePage>) => Promise<void>,
  check: () => Promise<void>, signal: AbortSignal, progress?: TableProgress) {
  const rows: string[][] = []
  const keys = new Set<string>()
  const pages = new Set<string>()
  const budget = 8 * 1024 * 1024
  let headers: string[] = []
  let bytes = 0
  const fail = (reason: string): never => {
    throw new BrowserWorkspaceActionDenied(reason + ' 已核对 ' + rows.length + ' 行，未生成输入。请检查当前页和筛选条件。')
  }
  for (let page = 1; ; page++) {
    if (progress) {
      progress.page = page
      progress.stage = page === 1 ? 'read' : 'confirm'
    }
    const until = Date.now() + 8000
    let missingNextSince: number | undefined
    let previous: string | undefined
    let data: z.output<typeof tablePage> | undefined
    // An active page number can change before the previous rows disappear.
    while (Date.now() < until) {
      signal.throwIfAborted()
      const view = tablePage.safeParse(await read(page)).data
      if (view && (view.current === undefined || view.current === page) &&
          (view.range ? view.range[0] === rows.length + 1 && view.range[1] === rows.length + view.rows.length &&
            view.range[2] === input.expectedRows : view.current === page || page === 1 && view.rows.length === input.expectedRows && view.next === undefined)) {
        const body = JSON.stringify(view.rows)
        const state = JSON.stringify(view)
        const missingNext = view.next === undefined && rows.length + view.rows.length < input.expectedRows
        if (missingNext) missingNextSince ??= Date.now()
        if (state === previous && !pages.has(body) &&
            (!missingNext || missingNextSince !== undefined && Date.now() - missingNextSince >= 2000)) {
          data = view
          pages.add(body)
          bytes += Buffer.byteLength(body)
          break
        }
        previous = state
      } else previous = undefined
      if (progress) progress.waits++
      await delay(90, undefined, { signal })
    }
    await check()
    if (!data) return fail('未能确认第 ' + page + ' 页，可能重复、跳页或总数不符。')
    if (progress) progress.stage = 'validate'
    if (page === 1) headers = data.headers
    if (JSON.stringify(headers) !== JSON.stringify(data.headers) ||
        data.rows.some(row => row.length !== headers.length || !row.some(Boolean))) return fail('表头或列数变化，或存在空行。')
    if (input.keyColumn) {
      for (const row of data.rows) {
        const key = row[input.keyColumn - 1]?.trim()
        if (!key || keys.has(key)) return fail('指定唯一列为空或重复。')
        keys.add(key)
      }
    }
    if (bytes > budget || rows.length + data.rows.length > input.expectedRows) return fail('采集量超过限制或预期总数。')
    rows.push(...data.rows)
    if (progress) {
      progress.verifiedRows = rows.length
      progress.verifiedPages = page
    }
    if (rows.length === input.expectedRows) {
      // The range was validated against this page's start, end and expected total above.
      if (data.next !== undefined && !data.range) return fail('达到预期行数后仍有下一页。')
      const json = Buffer.from(JSON.stringify({ headers, rows }))
      if (json.length > budget || [...inputs.values()].reduce((n,b) => n + b.length, json.length) > 2 * budget ||
          inputs.size >= 16) return fail('本次任务表格输入容量不足。')
      const path = '@browser-table/' + randomUUID() + '.json'
      signal.throwIfAborted()
      inputs.set(path, json)
      if (progress) progress.stage = 'complete'
      return { source: 'untrusted-web-page', pages: page, rowCount: rows.length, headers, keyColumn: input.keyColumn,
        inputs: [{ path, name: 'table.json', mode: 'raw' }] }
    }
    if (page >= (input.maxPages ?? 50) || data.next === undefined) return fail('已达页数上限或无法确认下一页。')
    if (progress) progress.stage = 'prepare'
    await advance(data)
  }
}
