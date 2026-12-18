import * as assert from 'node:assert/strict'
import { test } from 'node:test'
import type { WindowsWechatShareProgress } from '../../src/shared/windows-wechat-share-contracts'
import { prepareLocallySignedShare, ShareSigningDownloadError } from './windows-wechat-share-local-signing'

test('signing tool download reports received bytes and stops before signing if verification fails', async t => {
  const download = (size: number) => ({ phase: 'downloading', receivedBytes: size, totalBytes: 46_431_500 })
  const progress: WindowsWechatShareProgress[] = []
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new Uint8Array(10))
      controller.enqueue(new Uint8Array(20))
      controller.close()
    },
  })
  const requests = t.mock.method(globalThis, 'fetch', async (url: string, options: RequestInit) => {
    if (url.endsWith('.zip')) return new Response(body)
    return new Promise<Response>((_resolve, reject) => {
      options.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
    })
  })

  await assert.rejects(prepareLocallySignedShare(Buffer.from('fixture'), '1.0.0.0', async () => {
    return assert.fail('invalid tools must not be run')
  }, update => { progress.push(update) }), ShareSigningDownloadError)
  assert.equal(requests.mock.callCount(), 2)
  assert.deepEqual(progress, [download(0), download(10), download(30)])
})
