import * as assert from 'node:assert/strict'
import { test } from 'node:test'
import { collectTable } from './browser-table-collection'

for (const [name, second] of [
  ['duplicate page', { rows: [['1', 'a']] }],
  ['skipped range', { range: [3, 3, 3] }],
  ['duplicate key', { rows: [['1', 'b']] }],
  ['changed schema', { headers: ['different', 'name'] }],
  ['missing next page', { next: undefined }],
] as const) {
  test('collection never publishes partial inputs on ' + name, async () => {
    const inputs = new Map<string, Buffer>()
    let clicks = 0
    await assert.rejects(collectTable({ expectedRows: 3, keyColumn: 1 }, inputs,
      async page => {
        const base = { headers: ['id', 'name'], rows: [[String(page), 'a']], range: [page, page, 3], next: 0 }
        return page === 2 ? { ...base, ...second } : base
      },
      async () => { clicks++ }, async () => {}, new AbortController().signal), /未生成输入/)
    assert.equal(clicks, 1)
    assert.equal(inputs.size, 0)
  })
}

test('collection waits for a late next button before advancing once', async () => {
  let reads = 0
  let clicks = 0
  const result = await collectTable({ expectedRows: 2, keyColumn: 1 }, new Map(),
    async page => ({ headers: ['id'], rows: [[String(page)]], current: page,
      next: page === 1 && ++reads > 2 ? 0 : undefined }),
    async () => { clicks++ }, async () => {}, new AbortController().signal)
  assert.equal(clicks, 1)
  assert.equal(result.rowCount, 2)
})

test('a remaining next button requires a verified final range', async () => {
  const inputs = new Map<string, Buffer>()
  const collect = (range?: number[]) => collectTable({ expectedRows: 1 }, inputs,
    async () => ({ headers: ['id'], rows: [['1']], current: 1, range, next: 0 }),
    async () => assert.fail(), async () => {}, new AbortController().signal)
  await assert.rejects(collect(), /仍有下一页/)
  assert.equal(inputs.size, 0)
  assert.equal((await collect([1, 1, 1])).rowCount, 1)
  assert.equal(inputs.size, 1)
})

test('collection checks its page cap before clicking', async () => {
  const inputs = new Map<string, Buffer>()
  await assert.rejects(collectTable({ expectedRows: 2, maxPages: 1 }, inputs,
    async () => ({ headers: ['id'], rows: [['1']], current: 1, next: 0 }),
    async () => assert.fail(), async () => {}, new AbortController().signal), /页数上限/)
  assert.equal(inputs.size, 0)
})
