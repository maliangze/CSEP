import * as assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { configureClientProfile } from './client-profile'

test('uses separate installed and development profiles without touching LongSilicon data', t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'yutong-profile-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const original = join(root, 'longsilicon')
  mkdirSync(original)
  writeFileSync(join(original, 'marker'), 'original')
  for (const isPackaged of [true, false]) {
    const recorded = new Map()
    configureClientProfile({ isPackaged, getPath: () => root, setPath: (name, path) => { recorded.set(name, path) } })
    const profile = join(root, isPackaged ? 'yutong' : 'yutong-dev')
    assert.deepEqual([...recorded], [['userData', profile], ['sessionData', join(profile, 'chromium')]])
  }
  assert.equal(readFileSync(join(original, 'marker'), 'utf8'), 'original')
})

test('rejects a profile redirected to the original client directory before setting any paths', t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'yutong-profile-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const original = join(root, 'longsilicon')
  mkdirSync(original)
  symlinkSync(original, join(root, 'yutong'), process.platform === 'win32' ? 'junction' : 'dir')
  assert.throws(() => configureClientProfile({ isPackaged: true, getPath: () => root,
    setPath: () => assert.fail('redirected profile must not be configured') }), /must not redirect/)
})
