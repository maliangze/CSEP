import * as assert from 'node:assert/strict'
import { access, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { cleanExpiredMacWechatShares, parseMacWechatShareUrl, receiveMacWechatShare } from './mac-wechat-share'

const id = 'a'.repeat(32)
const zip = Buffer.from([0x50, 0x4b, 0x03, 0x04, ...new Array(24).fill(0)])

test('Mac share URL accepts only the fixed one-time token shape', () => {
  assert.equal(parseMacWechatShareUrl(`yutong-wechat-share://receive/${id}`), id)
  assert.equal(parseMacWechatShareUrl(`yutong-wechat-share://receive/${id}?extra=1`), undefined)
  assert.equal(parseMacWechatShareUrl('sep-import://skills/v1?instanceId=sep-default&sessionId=session_1'), undefined)
})

test('Mac share receiver consumes and removes a valid staged archive', async t => {
  const root = await mkdtemp(join(tmpdir(), 'csep-mac-share-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const file = join(root, `${id}.zip`)
  await writeFile(file, zip)
  let received = false
  assert.equal(await receiveMacWechatShare(id, root, async archive => { received = true; assert.deepEqual(archive, zip); return true }), true)
  assert.equal(received, true)
  await assert.rejects(access(file), { code: 'ENOENT' })
})

test('Mac share receiver rejects invalid, symlink and stale staged files', async t => {
  const root = await mkdtemp(join(tmpdir(), 'csep-mac-share-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  await writeFile(join(root, `${id}.zip`), Buffer.from('not zip'))
  assert.equal(await receiveMacWechatShare(id, root, async () => true), false)
  await writeFile(join(root, `${id}.zip`), zip)
  await utimes(join(root, `${id}.zip`), new Date(0), new Date(0))
  await cleanExpiredMacWechatShares(root, 11 * 60_000)
  assert.equal(await receiveMacWechatShare(id, root, async () => true), false)
})

test('Mac share receiver removes temporary archives after handoff failure', async t => {
  const root = await mkdtemp(join(tmpdir(), 'csep-mac-share-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const file = join(root, `${id}.zip`)
  await writeFile(file, zip)
  assert.equal(await receiveMacWechatShare(id, root, async () => false), false)
  await assert.rejects(access(file), { code: 'ENOENT' })
})
