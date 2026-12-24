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
  const client = createWindowsShareProtocolClient(application as never, 'D:\\Programs\\yutong\\宇彤枢云.exe', [
    '--user-data-dir=D:\\元机AI\\本地数据',
  ])

  assert.equal(client.isDefaultProtocolClient('yutong-wechat-share'), true)
  assert.equal(client.setAsDefaultProtocolClient('yutong-wechat-share'), true)
  assert.equal(client.removeAsDefaultProtocolClient('yutong-wechat-share'), true)
  assert.deepEqual(calls, [
    ['inspect', 'yutong-wechat-share', 'D:\\Programs\\yutong\\宇彤枢云.exe', ['--user-data-dir=D:\\元机AI\\本地数据']],
    ['register', 'yutong-wechat-share', 'D:\\Programs\\yutong\\宇彤枢云.exe', ['--user-data-dir=D:\\元机AI\\本地数据']],
    ['remove', 'yutong-wechat-share', 'D:\\Programs\\yutong\\宇彤枢云.exe', ['--user-data-dir=D:\\元机AI\\本地数据']],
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
  client.isDefaultProtocolClient('yutong-wechat-share')
  assert.deepEqual(calls, [['yutong-wechat-share', 'client.exe', []]])
})
