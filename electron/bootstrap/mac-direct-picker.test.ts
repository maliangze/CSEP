import * as assert from 'node:assert/strict'
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { registerMacProfile } from '../data/mac-direct-profiles'
import { MacDirectGrants } from '../runtime/conversation-script-runtime'
import { TaskManager } from '../runtime/task-manager'
import { macDirectLabels, pickMacDirectDirectory } from './mac-direct-picker'

test('Mac host picker binds one folder to the named entry and rejects invalid replies', async t => {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'csep-picker-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const account = join(root, 'account'), data = join(root, 'data')
  const files = join(root, '文档 space'), resources = join(root, 'resources')
  await Promise.all([mkdir(data), mkdir(files), mkdir(resources)])
  const tasks = new TaskManager(data)
  await tasks.initialize()
  await tasks.setCurrentUser('fixture', 'acceptance')
  await registerMacProfile(data, account)
  const grants = new MacDirectGrants(tasks, data, resources, account)
  for (const entry of ['conversation', 'arrangement', 'scheduled'] as const) {
    const current = () => grants.current(entry, tasks, resources)
    const select = () => pickMacDirectDirectory(grants, entry, async options => {
      assert.equal(current(), undefined)
      assert.deepEqual(options.properties, ['openDirectory', 'noResolveAliases'])
      assert.ok(options.buttonLabel?.includes(macDirectLabels[entry]))
      assert.equal(options.message?.includes('无人值守'), entry === 'scheduled')
      return { canceled: false, filePaths: [files] }
    })
    assert.equal(await select(), true)
    assert.equal(current()?.roots.filesRoot, files)
    assert.equal(await pickMacDirectDirectory(grants, entry, async () => ({ canceled: true, filePaths: [files] })), false)
    assert.equal(current(), undefined)
    for (const filePaths of [[], [''], [files, files], [resources], [data], ['relative']]) {
      await assert.rejects(pickMacDirectDirectory(grants, entry, async () => ({ canceled: false, filePaths })))
      assert.equal(current(), undefined)
    }
    await select()
    grants.revoke(entry)
    assert.equal(current(), undefined)
  }
})
