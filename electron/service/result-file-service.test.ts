import { test } from 'node:test'
import * as assert from 'node:assert/strict'
import { ReadableStream } from 'node:stream/web'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { ResultFileService } from './result-file-service'
import type { TaskOwnerScope } from '../data/scope-path'
import type { OpenResultFile, ResultActionFile } from '../data/result-file-store'
import { resultFileActionSchema } from '../../src/shared/result-files'

const input = { taskId: 'task', nodeId: 'node', deliverableId: 'file' }
function fixture(actionFile: ResultActionFile = { path: '/workspace/final.mp4', name: 'final.mp4', version: '1' }) {
  let scope: TaskOwnerScope | null = { memberId: 'member', enterpriseId: 'enterprise' }
  let closes = 0
  let changed = false
  const revealed: string[] = []
  const file: OpenResultFile = {
    mime: 'video/mp4', kind: 'video', size: 10,
    async validate() { if (changed) throw new Error('changed') },
    async close() { closes++ },
    stream(start, end, signal, check) { return new ReadableStream({ pull(controller) { signal.throwIfAborted(); check(); controller.enqueue(new TextEncoder().encode('0123456789'.slice(start, end + 1))); controller.close() } }, { highWaterMark: 0 }) },
  }
  const service = new ResultFileService({ scope: { currentScope: () => scope }, store: {
    async open() { return file }, async revealPath() { return '/workspace/final.mp4' }, async actionFile() { return actionFile },
  }, reveal: path => { revealed.push(path) } })
  return { service, revealed, closes: () => closes, setScope: (next: typeof scope) => { scope = next }, change: () => { changed = true } }
}

test('issues opaque media URLs and serves bounded GET, HEAD and byte ranges', async () => {
  const { service } = fixture()
  const preview = await service.preview(input)
  assert.match(preview.url, /^sep-result:\/\/preview\/[a-f0-9]{64}$/)
  assert.equal(preview.kind, 'video')
  const full = await service.handle(new Request(preview.url))
  assert.equal(full.status, 200); assert.equal(await full.text(), '0123456789')
  for (const [range, expected, contentRange] of [['bytes=2-5', '2345', 'bytes 2-5/10'], ['bytes=7-', '789', 'bytes 7-9/10'], ['bytes=-3', '789', 'bytes 7-9/10'], ['bytes=8-999', '89', 'bytes 8-9/10']]) {
    const response = await service.handle(new Request(preview.url, { headers: { Range: range! } }))
    assert.equal(response.status, 206); assert.equal(response.headers.get('content-range'), contentRange); assert.equal(await response.text(), expected)
  }
  const head = await service.handle(new Request(preview.url, { method: 'HEAD' }))
  assert.equal(head.headers.get('content-length'), '10'); assert.equal(await head.text(), '')
  assert.equal(head.headers.get('cache-control'), 'no-store')
  for (const range of ['bytes=10-', 'bytes=5-2', 'bytes=-0', 'bytes=1-2,4-5', 'bytes=-', 'bytes=-999999999999999999999999999999', 'garbage']) {
    const response = await service.handle(new Request(preview.url, { headers: { Range: range } }))
    assert.equal(response.status, 416); assert.equal(response.headers.get('content-range'), 'bytes */10')
  }
  assert.equal((await service.handle(new Request(preview.url, { method: 'POST' }))).status, 405)
  await service.release({ url: preview.url })
})

test('opens WeChat attachment media and rejects invalid preview requests', async () => {
  const request = { sessionId: 'session', wechatPreviewId: '98852318-acb3-4f70-a91f-5edd10670085', fileIndex: 0 }
  const bytes = new TextEncoder().encode('0123456789')
  const service = new ResultFileService({
    scope: { currentScope: () => ({ memberId: 'member', enterpriseId: 'enterprise' }) },
    store: {
      async open() { assert.fail('WeChat attachments must use their own media source') },
      async revealPath() { assert.fail('preview must not reveal a file') },
      async actionFile() { assert.fail('preview must not open a file') },
    },
    reveal: () => undefined,
    async wechatMedia(input) {
      assert.deepEqual(input, request)
      return { mime: 'video/mp4', kind: 'video', size: bytes.length, validate: async () => undefined, read: () => bytes }
    },
  })
  await assert.rejects(service.preview({ ...request, fileIndex: -1 }), { name: 'ZodError' })
  const preview = await service.preview(request)
  assert.equal(preview.kind, 'video')
  const response = await service.handle(new Request(preview.url, { headers: { Range: 'bytes=2-5' } }))
  assert.equal(response.status, 206)
  assert.equal(await response.text(), '2345')
  await service.release({ url: preview.url })
})

test('release and authentication cleanup revoke media access and close handles', async () => {
  const f = fixture(), preview = await f.service.preview(input)
  await f.service.release({ url: preview.url })
  assert.equal(f.closes(), 1); assert.equal((await f.service.handle(new Request(preview.url))).status, 404)
  const next = await f.service.preview(input)
  f.service.clear()
  assert.equal(f.closes(), 2); assert.equal((await f.service.handle(new Request(next.url))).status, 404)
})

test('inline CAD apps use a separate origin and are revoked with their verified result', async () => {
  const owner = { memberId: 'member', enterpriseId: 'enterprise' }
  let scope: TaskOwnerScope | null = owner
  let appClosed = false
  const toolCalls: unknown[] = []
  const file: OpenResultFile = {
    name: 'assembly.step', mime: 'model/step', kind: 'cad', size: 14,
    validate: async () => undefined, authorize: async () => undefined, close: async () => undefined,
    stream: () => new ReadableStream(),
  }
  const service = new ResultFileService({ scope: { currentScope: () => scope }, store: {
    open: async () => file, revealPath: async () => '/workspace/assembly.step',
    actionFile: async () => ({ path: '/workspace/assembly.step', name: 'assembly.step', version: '1' }),
  }, reveal: () => undefined, openCadApp: async () => ({ html: '<!doctype html>', toolResult: { content: [] },
    close: async () => { appClosed = true }, request: async input => { toolCalls.push(input); return { content: [] } },
  }) })
  const request = { taskId: 'task', fileId: 'task-file-0' }
  const plain = await service.preview(request)
  assert.equal(plain.cadApp, undefined)
  const preview = await service.preview({ ...request, inlineCad: true })
  const token = preview.url.split('/').at(-1)
  assert.equal(preview.cadApp?.url, `sep-result://${token}.cad-app/index.html`)
  const app = await service.handle(new Request(preview.cadApp!.url))
  assert.equal(app.status, 200)
  assert.equal(await app.text(), '<!doctype html>')
  assert.match(app.headers.get('Content-Security-Policy')!, /connect-src data: blob:;.*sandbox allow-scripts allow-same-origin/)
  assert.equal((await service.handle(new Request(new URL('another-page', preview.cadApp!.url)))).status, 404)
  assert.equal((await service.handle(new Request(preview.cadApp!.url, { method: 'POST' }))).status, 405)
  const tool = { url: preview.url, name: 'cad_sync' as const, arguments: {} }
  await assert.rejects(service.cadPreviewTool({ ...tool, url: plain.url }))
  await service.cadPreviewTool(tool)
  assert.deepEqual(toolCalls, [tool])
  scope = { ...owner, memberId: 'other' }
  await assert.rejects(service.cadPreviewTool(tool))
  assert.equal((await service.handle(new Request(preview.cadApp!.url))).status, 403)
  assert.equal(appClosed, true)
  await assert.rejects(service.cadPreviewTool(tool))
  assert.equal((await service.handle(new Request(preview.cadApp!.url))).status, 404)
  service.clear()
})

test('scope changes and file edits deny requests, including an already created stream', async () => {
  const f = fixture(), preview = await f.service.preview(input)
  f.setScope({ memberId: 'other', enterpriseId: 'enterprise' })
  assert.equal((await f.service.handle(new Request(preview.url))).status, 403)
  assert.equal(f.closes(), 1)
  const edited = fixture(), second = await edited.service.preview(input)
  edited.change()
  assert.equal((await edited.service.handle(new Request(second.url))).status, 403)
  const streaming = fixture(), third = await streaming.service.preview(input)
  const response = await streaming.service.handle(new Request(third.url))
  streaming.setScope(null)
  await assert.rejects(response.arrayBuffer())
})

test('rejects untrusted paths and only reveals a path resolved by the store', async () => {
  const f = fixture()
  await assert.rejects(f.service.reveal({ ...input, path: '/etc/passwd' } as typeof input))
  await f.service.reveal(input)
  assert.deepEqual(f.revealed, ['/workspace/final.mp4'])
  f.setScope(null)
  await assert.rejects(f.service.reveal(input))
  await assert.rejects(f.service.release({ url: 'file:///etc/passwd' }))
})

test('Save As preserves bytes and extension, does not overwrite, and rechecks scope after the picker', async t => {
  const root = await mkdtemp(join(tmpdir(), 'csep-result-service-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const source = join(root, 'file.pdf'), destination = join(root, 'saved')
  await writeFile(source, 'original bytes')
  const f = fixture({ path: source, name: 'file.pdf', version: '1' })
  assert.equal(await f.service.saveAs(input, async name => { assert.equal(name, 'file.pdf'); return null }), false)
  assert.equal(await f.service.saveAs(input, async () => destination), true)
  assert.equal(await readFile(destination + '.pdf', 'utf8'), 'original bytes')
  await assert.rejects(f.service.saveAs(input, async () => destination))
  await assert.rejects(f.service.saveAs(input, async () => destination + '.exe'))
  await assert.rejects(f.service.saveAs(input, async () => { f.setScope(null); return join(root, 'leak.pdf') }))
  await assert.rejects(readFile(join(root, 'leak.pdf')), { code: 'ENOENT' })
})

test('opens an authorized, correctly typed attachment copy and never launches executable or shortcut paths', async t => {
  const root = await mkdtemp(join(tmpdir(), 'csep-result-service-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const source = join(root, 'source')
  await writeFile(source, 'original bytes')
  const f = fixture({ path: source, name: 'brief.pdf', version: '1', temporaryOpen: true })
  t.after(() => f.service.clear())
  await f.service.openDefault(input, async path => {
    assert.notEqual(path, source)
    assert.match(path, /\.pdf$/)
    assert.equal(await readFile(path, 'utf8'), 'original bytes')
    return ''
  })
  for (const name of ['run.exe', 'site.url', 'shortcut.lnk', 'script.ps1']) {
    const unsafe = fixture({ path: join(root, name), name: 'brief.pdf', version: '1' })
    await assert.rejects(unsafe.service.openDefault(input, async () => assert.fail('Shell must not be invoked')))
  }
})

test('opens ordinary results without requiring a listed extension and keeps their original paths', async () => {
  for (const name of ['index.html', 'style.css', 'scene.blend', 'README']) {
    const source = join('/workspace', name)
    const { service } = fixture({ path: source, name, version: '1' })
    await service.openDefault(input, async path => { assert.equal(path, source); return '' })
    assert.equal(await service.openWith(input, async (path, _signal, recheck) => {
      await recheck()
      assert.equal(path, source)
      return true
    }), true)
  }
})

test('requires deliberate app selection for scripts and blocks direct launch of executable files', async () => {
  for (const name of ['app.js', 'chart.umd.js', 'app.JS. ', 'script.ps1']) {
    const path = join('/workspace', name)
    const { service } = fixture({ path, name: 'result.txt', version: '1' })
    await assert.rejects(service.openDefault(input, async () => assert.fail('Shell must not be invoked')), { code: 'INVALID_ARGUMENT' })
    assert.equal(await service.openWith(input, async selected => { assert.equal(selected, path); return true }), true)
  }
  const { service } = fixture({ path: '/workspace/tool', name: 'tool', version: '1', executable: true })
  await assert.rejects(service.openDefault(input, async () => assert.fail('Shell must not be invoked')), { code: 'INVALID_ARGUMENT' })
  const copy = fixture({ path: '/workspace/stored', name: 'script.js', version: '1', temporaryOpen: true })
  await assert.rejects(copy.service.openDefault(input, async () => assert.fail('Shell must not be invoked')), { code: 'INVALID_ARGUMENT' })
})

test('open-with accepts only a result identity and skips the picker for unsafe types', async () => {
  assert.ok(resultFileActionSchema.safeParse({ action: 'open-with', file: input }).success)
  for (const extra of [{ path: '/some/file.txt' }, { app: '/some/app' }]) {
    assert.equal(resultFileActionSchema.safeParse({ action: 'open-with', file: { ...input, ...extra } }).success, false)
    assert.equal(resultFileActionSchema.safeParse({ action: 'open-with', file: input, ...extra }).success, false)
  }
  for (const name of ['run.exe', 'shortcut.LNK. ', 'site.url']) {
    const blocked = fixture({ path: join('/workspace', name), name: 'result.txt', version: '1' })
    await assert.rejects(blocked.service.openWith(input, async () => assert.fail('Must not open the picker')), { code: 'INVALID_ARGUMENT' })
  }
})

test('open-with discards a temporary copy on cancellation and retains it after launch', async t => {
  const root = await mkdtemp(join(tmpdir(), 'csep-result-open-with-'))
  const source = join(root, 'source')
  await writeFile(source, 'verified copy')
  const f = fixture({ path: source, name: '成果.txt', version: '1', temporaryOpen: true })
  t.after(async () => { f.service.clear(); await rm(root, { recursive: true, force: true }) })
  let cancelledCopy = '', openedCopy = ''
  assert.equal(await f.service.openWith(input, async path => {
    cancelledCopy = path
    assert.match(path, /\.txt$/)
    assert.equal(await readFile(path, 'utf8'), 'verified copy')
    return false
  }), false)
  await assert.rejects(readFile(cancelledCopy), { code: 'ENOENT' })
  assert.equal(await f.service.openWith(input, async (path, _signal, recheck) => {
    await recheck()
    openedCopy = path
    return true
  }), true)
  assert.equal(await readFile(openedCopy, 'utf8'), 'verified copy')
})

test('open-with prevents overlapping pickers and aborts pending selection on scope cleanup', async () => {
  const f = fixture()
  let start!: () => void
  const pickerOpened = new Promise<void>(resolve => { start = resolve })
  const pending = f.service.openWith(input, async (_path, signal) => new Promise<boolean>((_resolve, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), { once: true })
    start()
  }))
  await pickerOpened
  await assert.rejects(f.service.openWith(input, async () => assert.fail('Only one picker may open')), { code: 'INVALID_STATE' })
  const rejected = assert.rejects(pending, { code: 'AUTH_REQUIRED' })
  f.service.clear()
  await rejected
  assert.equal(await f.service.openWith(input, async () => false), false)
})

test('open-with rechecks the result version before a separate app launch', async () => {
  const file = { path: '/workspace/meeting.txt', name: 'meeting.txt', version: '1' }
  const owner = { memberId: 'member', enterpriseId: 'enterprise' }
  const service = new ResultFileService({ scope: { currentScope: () => owner }, store: {
    async open() { throw new Error('Unexpected preview') }, async revealPath() { return file.path }, async actionFile() { return { ...file } },
  }, reveal: () => undefined })
  await assert.rejects(service.openWith(input, async (_path, _signal, recheck) => {
    file.version = '2'
    await recheck()
    assert.fail('A replaced file must not be opened')
  }), { code: 'INVALID_STATE' })
})
