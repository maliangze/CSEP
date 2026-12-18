import * as assert from 'node:assert/strict'
import { test } from 'node:test'
import { createWindowsShareProtocolClient } from './windows-share-protocol-client'

test('checks, registers, and removes the same packaged client command arguments', () => {
  const calls: unknown[][] = []
  const application = {
    isDefaultProtocolClient: (...args: unknown[]) => { calls.push(['inspect', ...args]); return true },
    setAsDefaultProtocolClient: (...args: unknown[]) => { calls.push(['register', ...args]); return true },
    removeAsDefaultProtocolClient: (...args: unknown[]) => { calls.push(['remove', ...args]); return true },
  }
  const client = createWindowsShareProtocolClient(application as never, 'D:\\Programs\\longsilicon\\元机AI.exe', [
    '--user-data-dir=D:\\元机AI\\本地数据',
  ])

  assert.equal(client.isDefaultProtocolClient('yuanji-wechat-share'), true)
  assert.equal(client.setAsDefaultProtocolClient('yuanji-wechat-share'), true)
  assert.equal(client.removeAsDefaultProtocolClient('yuanji-wechat-share'), true)
  assert.deepEqual(calls, [
    ['inspect', 'yuanji-wechat-share', 'D:\\Programs\\longsilicon\\元机AI.exe', ['--user-data-dir=D:\\元机AI\\本地数据']],
    ['register', 'yuanji-wechat-share', 'D:\\Programs\\longsilicon\\元机AI.exe', ['--user-data-dir=D:\\元机AI\\本地数据']],
    ['remove', 'yuanji-wechat-share', 'D:\\Programs\\longsilicon\\元机AI.exe', ['--user-data-dir=D:\\元机AI\\本地数据']],
  ])
})

test('preserves an empty argument list for clients using the default profile', () => {
  const calls: unknown[][] = []
  const application = {
    isDefaultProtocolClient: (...args: unknown[]) => { calls.push(args); return true },
    setAsDefaultProtocolClient: (...args: unknown[]) => { calls.push(args); return true },
    removeAsDefaultProtocolClient: (...args: unknown[]) => { calls.push(args); return true },
  }
  const client = createWindowsShareProtocolClient(application as never, 'client.exe')
  client.isDefaultProtocolClient('yuanji-wechat-share')
  assert.deepEqual(calls, [['yuanji-wechat-share', 'client.exe', []]])
})
