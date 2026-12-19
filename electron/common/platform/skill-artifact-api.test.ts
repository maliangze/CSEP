import { afterEach, describe, it } from 'node:test'
import * as assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { gzipSync } from 'node:zlib'
import { config } from '../config'
import { AuthApiError } from './platform-api'
import { downloadSkillArtifact } from './skill-artifact-api'
import { type SkillArtifactAvailable } from './skill-artifact-contract'

const originalFetch = globalThis.fetch
afterEach(() => { globalThis.fetch = originalFetch })

const bytes = Buffer.from('---\r\nname: example-skill\r\ndescription: Example\r\n---\r\n\r\n# Exact source  \r\n\t')
const digest = createHash('sha256').update(bytes).digest('hex')
const artifact: SkillArtifactAvailable = {
  protocolVersion: 1, capabilityId: 'cap-1', versionId: 'approved-1', approvedContentSha256: 'a'.repeat(64),
  status: 'AVAILABLE', format: 'single-file', installationDirectory: 'example-skill', entryPath: 'SKILL.md',
  entrySha256: digest, artifactSha256: digest, byteLength: bytes.length, fileCount: 1,
  downloadPath: '/client/subscriptions/sub-1/skills/cap-1/versions/approved-1/artifact',
}

function headers(value: SkillArtifactAvailable = artifact): Record<string, string> {
  return { 'Content-Type': value.format === 'zip' ? 'application/zip' : 'text/markdown; charset=utf-8',
    'Content-Length': String(value.byteLength), 'X-SHA256': value.artifactSha256 }
}

async function flush(): Promise<void> {
  await new Promise<void>(resolve => setImmediate(resolve))
}

describe('skill artifact rate limit recovery', () => {
  it('surfaces the last 429 when the retry count or cumulative wait is exhausted', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    for (const [seconds, retries] of [[1, 3], [151, 1], [99999999999999, 0]]) {
      let calls = 0
      globalThis.fetch = async () => Response.json({ retryAfterSeconds: seconds }, {
        status: 429, headers: { 'X-Request-ID': `artifact-${++calls}` },
      })
      const rejected = assert.rejects(downloadSkillArtifact('sub-1', artifact, 'access'), error => {
        assert.ok(error instanceof AuthApiError)
        assert.equal(error.statusCode, 429)
        assert.equal(error.error.requestId, `artifact-${retries + 1}`)
        assert.equal(error.error.retryAfterMs, seconds * 1000)
        return true
      })
      for (let i = 0; i < retries; i++) {
        await flush()
        t.mock.timers.tick(seconds * 1000)
      }
      await rejected
      assert.equal(calls, retries + 1)
    }
  })
  it('does not impose a fixed skill download deadline and preserves caller cancellation', async t => {
    t.mock.method(AbortSignal, 'timeout', () => { throw new Error('Unexpected fixed download timeout') })
    const controller = new AbortController()
    globalThis.fetch = async (_url, init) => {
      assert.equal(init?.signal, controller.signal)
      return new Response(bytes, { headers: headers() })
    }
    assert.deepEqual(await downloadSkillArtifact('sub-1', artifact, 'access', { signal: controller.signal }), bytes)
  })
  it('waits for Retry-After and releases the rejected body before requesting the same artifact', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    let calls = 0
    let rejectedResponse: Response | undefined
    globalThis.fetch = async (url, init) => {
      assert.equal(String(url), `${config.SEP_BASE_URL}${artifact.downloadPath}`)
      assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer ordinary-access')
      if (++calls === 1) return rejectedResponse = new Response('Rate limited', {
        status: 429, headers: { 'Retry-After': '3' },
      })
      assert.equal(rejectedResponse?.body?.locked, false)
      assert.equal(rejectedResponse?.bodyUsed, true)
      return new Response(bytes, { headers: headers() })
    }
    const pending = downloadSkillArtifact('sub-1', artifact, 'ordinary-access')
    await flush()
    assert.equal(rejectedResponse?.body?.locked, false)
    assert.equal(rejectedResponse?.bodyUsed, true)
    t.mock.timers.tick(2999)
    await flush()
    assert.equal(calls, 1)
    t.mock.timers.tick(1)
    assert.deepEqual(await pending, bytes)
    assert.equal(calls, 2)
  })

  it('backs off for 2, 4 and 8 seconds and keeps waiting until the original download succeeds', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    let calls = 0
    globalThis.fetch = async () => ++calls <= 3 ? new Response(null, { status: 429 }) : new Response(bytes, { headers: headers() })
    const pending = downloadSkillArtifact('sub-1', artifact, 'access')
    await flush()
    for (const [index, delay] of [2000, 4000, 8000].entries()) {
      t.mock.timers.tick(delay - 1)
      await flush()
      assert.equal(calls, index + 1)
      t.mock.timers.tick(1)
      await flush()
      assert.equal(calls, index + 2)
    }
    assert.deepEqual(await pending, bytes)
  })

  it('supports HTTP date retry hints without retrying before the specified time', async t => {
    const now = Date.UTC(2026, 9, 21)
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now })
    let calls = 0
    globalThis.fetch = async () => ++calls === 1
      ? new Response(null, { status: 429, headers: { 'Retry-After': new Date(now + 90_000).toUTCString() } })
      : new Response(bytes, { headers: headers() })
    const pending = downloadSkillArtifact('sub-1', artifact, 'access')
    await flush()
    t.mock.timers.tick(89_999)
    await flush()
    assert.equal(calls, 1)
    t.mock.timers.tick(1)
    assert.deepEqual(await pending, bytes)
  })

  it('waits beyond five minutes and allows cancellation without retrying early', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    for (const hint of ['301', '600']) {
      let calls = 0
      const controller = new AbortController()
      globalThis.fetch = async () => { calls++; return new Response(null, { status: 429, headers: { 'Retry-After': hint } }) }
      const pending = downloadSkillArtifact('sub-1', artifact, 'access', { signal: controller.signal })
      const rejected = assert.rejects(pending, { name: 'AbortError' })
      await flush()
      t.mock.timers.tick(Number(hint) * 1000 - 1)
      await flush()
      assert.equal(calls, 1)
      controller.abort()
      await rejected
    }
  })

  it('uses fallback backoff for malformed hints and does not retry a subsequent permission failure', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    for (const hint of ['garbage', '-1', '1e3']) {
      let calls = 0
      globalThis.fetch = async () => ++calls === 1
        ? new Response(null, { status: 429, headers: { 'Retry-After': hint } })
        : new Response(null, { status: 403 })
      const rejected = assert.rejects(downloadSkillArtifact('sub-1', artifact, 'access'), error => error instanceof AuthApiError && error.statusCode === 403)
      await flush()
      t.mock.timers.tick(1999)
      await flush()
      assert.equal(calls, 1)
      t.mock.timers.tick(1)
      await rejected
      assert.equal(calls, 2)
    }
  })

  it('cancels waiting and never sends another request after cancellation', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const controller = new AbortController()
    let calls = 0
    globalThis.fetch = async () => { calls++; return new Response(null, { status: 429, headers: { 'Retry-After': '90' } }) }
    const rejected = assert.rejects(downloadSkillArtifact('sub-1', artifact, 'access', { signal: controller.signal }), { name: 'AbortError' })
    await flush()
    controller.abort()
    await rejected
    t.mock.timers.tick(90_000)
    assert.equal(calls, 1)
  })

  it('does not resend a stale access token if the owner changes while waiting', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    let current = true
    let calls = 0
    globalThis.fetch = async () => { calls++; return new Response(null, { status: 429 }) }
    const rejected = assert.rejects(downloadSkillArtifact('sub-1', artifact, 'access', {
      assertCurrent: () => { if (!current) throw new Error('scope changed') },
    }), /scope changed/)
    await flush()
    current = false
    t.mock.timers.tick(2000)
    await rejected
    assert.equal(calls, 1)
  })
})

describe('skill artifact authenticated download', () => {
  it('returns exact Buffer bytes using only the ordinary access token and configured API prefix', async () => {
    let calls = 0
    globalThis.fetch = async (input, init) => {
      calls++
      assert.equal(String(input), `${config.SEP_BASE_URL}${artifact.downloadPath}`)
      assert.equal(init?.method, 'GET')
      assert.deepEqual([...new Headers(init?.headers)], [['authorization', 'Bearer ordinary-access']])
      assert.equal(init?.credentials, 'omit')
      assert.equal(init?.redirect, 'error')
      assert.equal(init?.signal, undefined)
      return new Response(bytes, { headers: headers() })
    }
    const result = await downloadSkillArtifact('sub-1', artifact, 'ordinary-access')
    assert.ok(Buffer.isBuffer(result))
    assert.deepEqual(result, bytes)
    assert.equal(calls, 1)
  })

  it('supports ZIP transport integrity without extracting or installing it', async () => {
    const zip = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x00])
    const descriptor: SkillArtifactAvailable = { ...artifact, format: 'zip', entryPath: 'example-skill/SKILL.md',
      byteLength: zip.length, artifactSha256: createHash('sha256').update(zip).digest('hex'), fileCount: 2 }
    globalThis.fetch = async () => new Response(zip, { headers: headers(descriptor) })
    assert.deepEqual(await downloadSkillArtifact('sub-1', descriptor, 'access'), zip)
  })

  it('rejects invalid/blocked descriptors, IDs, identities and missing tokens before sending any request', async () => {
    globalThis.fetch = async () => { assert.fail('Invalid input must not reach the network') }
    for (const override of [
      { status: 'BLOCKED', reason: 'PACKAGE_REQUIRED' }, { protocolVersion: 2 },
      { downloadPath: '/client/subscriptions/other/skills/cap-1/versions/approved-1/artifact' },
      { downloadPath: '/client/subscriptions/sub-1/skills/other/versions/approved-1/artifact' },
      { downloadPath: '/client/subscriptions/sub-1/skills/cap-1/versions/other/artifact' },
      { capabilityId: 'other' }, { versionId: 'other' }, { apiKey: 'private' },
      { downloadPath: `https://example.com${artifact.downloadPath}` }, { downloadPath: `/api${artifact.downloadPath}` },
      { downloadPath: `${artifact.downloadPath}?token=private` }, { byteLength: Number.MAX_SAFE_INTEGER + 1 },
    ]) await assert.rejects(downloadSkillArtifact('sub-1', { ...artifact, ...override } as SkillArtifactAvailable, 'access'))
    for (const id of ['', '..', 'a/b', 'a%2fb', 'a'.repeat(129)]) {
      await assert.rejects(downloadSkillArtifact(id, artifact, 'access'))
    }
    for (const token of ['', '  ']) await assert.rejects(downloadSkillArtifact('sub-1', artifact, token))
  })

  for (const status of [401, 403, 404, 409, 500]) {
    it(`propagates HTTP ${status} without a legacy fallback or leaking response secrets`, async () => {
      let calls = 0
      let rejectedResponse: Response | undefined
      globalThis.fetch = async () => {
        calls++
        return rejectedResponse = new Response('private-upstream-message', { status })
      }
      await assert.rejects(downloadSkillArtifact('sub-1', artifact, 'private-access-token'), error => {
        assert.ok(error instanceof AuthApiError)
        assert.equal(error.statusCode, status)
        assert.doesNotMatch(error.message, /private/)
        return true
      })
      assert.equal(calls, 1)
      assert.equal(rejectedResponse?.body?.locked, false)
      assert.equal(rejectedResponse?.bodyUsed, true)
    })
  }

  it('rejects redirect statuses and already redirected responses', async () => {
    for (const status of [301, 302, 303, 307, 308]) {
      globalThis.fetch = async () => new Response(null, { status, headers: { Location: 'https://example.com/private' } })
      await assert.rejects(downloadSkillArtifact('sub-1', artifact, 'access'), /redirects are forbidden/)
    }
    globalThis.fetch = async () => {
      const response = new Response(bytes, { headers: headers() })
      Object.defineProperty(response, 'redirected', { value: true })
      return response
    }
    await assert.rejects(downloadSkillArtifact('sub-1', artifact, 'access'), /redirects are forbidden/)
  })

  it('requires matching MIME, valid optional identity length and X-SHA256 headers before reading bytes', async () => {
    const cases = [
      { field: 'Content-Type', value: null }, { field: 'Content-Type', value: 'text/plain' },
      { field: 'Content-Type', value: 'application/zip' }, { field: 'Content-Type', value: 'application/json' },
      { field: 'Content-Length', value: '0' },
      { field: 'Content-Length', value: String(bytes.length + 1) }, { field: 'Content-Length', value: `${bytes.length}.0` },
      { field: 'Content-Length', value: `${bytes.length}e0` },
      { field: 'Content-Length', value: '9007199254740992' },
      { field: 'X-SHA256', value: null }, { field: 'X-SHA256', value: digest.toUpperCase() },
      { field: 'X-SHA256', value: 'b'.repeat(64) },
    ]
    for (const { field, value } of cases) {
      let cancelled = false
      globalThis.fetch = async () => {
        const responseHeaders = new Headers(headers())
        if (value === null) responseHeaders.delete(field)
        else responseHeaders.set(field, value)
        return new Response(new ReadableStream({ cancel() { cancelled = true } }), { headers: responseHeaders })
      }
      await assert.rejects(downloadSkillArtifact('sub-1', artifact, 'access'), /MIME mismatch|content length mismatch|checksum header mismatch/)
      assert.equal(cancelled, true, field)
    }
  })

  it('accepts a missing transport length only when the actual body length and hash match', async () => {
    const responseHeaders = new Headers(headers())
    responseHeaders.delete('Content-Length')
    for (const body of [bytes, bytes.subarray(1), Buffer.alloc(bytes.length), Buffer.concat([bytes, bytes])]) {
      globalThis.fetch = async () => new Response(body, { headers: responseHeaders })
      if (body === bytes) assert.deepEqual(await downloadSkillArtifact('sub-1', artifact, 'access'), bytes)
      else await assert.rejects(downloadSkillArtifact('sub-1', artifact, 'access'), /body length mismatch|SHA256 mismatch|declared length/)
    }
  })

  it('accepts an artifact larger than 20 MB when the declared bytes and hash match', async () => {
    const largeBytes = Buffer.alloc(20 * 1024 * 1024 + 1, 0x61)
    const largeDigest = createHash('sha256').update(largeBytes).digest('hex')
    const largeArtifact: SkillArtifactAvailable = { ...artifact, byteLength: largeBytes.length,
      entrySha256: largeDigest, artifactSha256: largeDigest }
    globalThis.fetch = async () => new Response(largeBytes, { headers: headers(largeArtifact) })
    assert.deepEqual(await downloadSkillArtifact('sub-1', largeArtifact, 'access'), largeBytes)
  })

  it('accepts a compressed wire length larger than 20 MB when the decoded artifact matches', async () => {
    globalThis.fetch = async () => new Response(bytes, { headers: {
      ...headers(), 'Content-Encoding': 'gzip', 'Content-Length': String(21 * 1024 * 1024),
    } })
    assert.deepEqual(await downloadSkillArtifact('sub-1', artifact, 'access'), bytes)
  })

  for (const encoding of ['identity', 'gzip']) {
    for (const framing of ['content-length', 'chunked']) {
      it(`validates decoded bytes over real HTTP with ${encoding} ${framing}`, async t => {
        let body = bytes
        const server = createServer((_request, response) => {
          const wire = encoding === 'gzip' ? gzipSync(body) : body
          const responseHeaders: Record<string, string> = {
            'Content-Type': 'text/markdown; charset=utf-8', 'X-SHA256': digest, 'Content-Encoding': encoding,
          }
          if (framing === 'content-length') responseHeaders['Content-Length'] = String(wire.length)
          response.writeHead(200, responseHeaders)
          response.write(wire.subarray(0, 5))
          response.end(wire.subarray(5))
        })
        server.listen(0, '127.0.0.1')
        await once(server, 'listening')
        t.after(async () => {
          server.closeAllConnections()
          await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
        })
        const address = server.address()
        assert.ok(address && typeof address !== 'string')
        globalThis.fetch = async (_input, init) => originalFetch(`http://127.0.0.1:${address.port}${artifact.downloadPath}`, init)
        assert.deepEqual(await downloadSkillArtifact('sub-1', artifact, 'access'), bytes)
        // Transport compression must not weaken decoded length or integrity checks.
        for (const invalid of [bytes.subarray(1), Buffer.alloc(bytes.length), Buffer.concat([bytes, bytes])]) {
          body = invalid
          await assert.rejects(downloadSkillArtifact('sub-1', artifact, 'access'), /content length mismatch|body length mismatch|SHA256 mismatch|declared length/)
        }
      })
    }
  }

  it('counts streamed bytes independently of the advertised length and cancels overflow immediately', async () => {
    let cancelled = false
    globalThis.fetch = async () => new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(bytes)
        controller.enqueue(Buffer.from('extra'))
      },
      cancel() { cancelled = true },
    }), { headers: headers() })
    await assert.rejects(downloadSkillArtifact('sub-1', artifact, 'access'), /declared length/)
    assert.equal(cancelled, true)
  })

  it('accepts multiple chunks only when their exact byte count and actual hash match', async () => {
    globalThis.fetch = async () => new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(bytes.subarray(0, 5))
        controller.enqueue(bytes.subarray(5))
        controller.close()
      },
    }), { headers: headers() })
    assert.deepEqual(await downloadSkillArtifact('sub-1', artifact, 'access'), bytes)
  })

  it('rejects a truncated body, wrong actual hash, empty body and non-200 success status', async () => {
    for (const body of [bytes.subarray(0, bytes.length - 1), Buffer.alloc(bytes.length)]) {
      globalThis.fetch = async () => new Response(body, { headers: headers() })
      await assert.rejects(downloadSkillArtifact('sub-1', artifact, 'access'), /body length mismatch|SHA256 mismatch/)
    }
    globalThis.fetch = async () => new Response(null, { headers: headers() })
    await assert.rejects(downloadSkillArtifact('sub-1', artifact, 'access'), /body is missing/)
    globalThis.fetch = async () => new Response(bytes, { status: 206, headers: headers() })
    await assert.rejects(downloadSkillArtifact('sub-1', artifact, 'access'), /response status/)
  })

  it('propagates network and stream errors without retrying', async () => {
    for (const duringStream of [false, true]) {
      let calls = 0
      globalThis.fetch = async () => {
        calls++
        if (!duringStream) throw new Error('Network unavailable')
        return new Response(new ReadableStream({ start(controller) { controller.error(new Error('Stream interrupted')) } }), { headers: headers() })
      }
      await assert.rejects(downloadSkillArtifact('sub-1', artifact, 'access'), error => {
        if (duringStream) {
          assert.ok(error instanceof Error)
          assert.match(error.message, /Stream interrupted/)
        } else {
          assert.ok(error instanceof AuthApiError)
          assert.equal(error.statusCode, 0)
          assert.match(JSON.stringify(error.error.diagnostic?.transportError), /Network unavailable/)
          assert.doesNotMatch(error.message, /Network unavailable/)
        }
        return true
      })
      assert.equal(calls, 1)
    }
  })

  it('does not retry 429 responses refused by the body or header', async () => {
    for (const [body, headers] of [[{ retryable: false }, {}], [{ retryable: true }, { 'X-Should-Retry': 'false' }]] as const) {
      let calls = 0
      globalThis.fetch = async () => { calls++; return Response.json(body, { status: 429, headers }) }
      await assert.rejects(downloadSkillArtifact('sub-1', artifact, 'access'), error => error instanceof AuthApiError
        && error.error.diagnostic?.retryable === false)
      assert.equal(calls, 1)
    }
  })

  for (const baseUrl of ['https://api.example.com', 'https://api.example.com/api', 'https://api.example.com/custom/v2/']) {
    it(`retains the configured API prefix ${baseUrl}`, () => {
      execFileSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', `
        import assert from 'node:assert/strict';
        import { downloadSkillArtifact } from ${JSON.stringify(new URL('./skill-artifact-api.ts', import.meta.url).href)};
        const bytes = Buffer.from(${JSON.stringify([...bytes])});
        globalThis.fetch = async (input, init) => {
          assert.equal(String(input), ${JSON.stringify(baseUrl.replace(/\/+$/, '') + artifact.downloadPath)});
          assert.equal(new Headers(init.headers).get('Authorization'), 'Bearer ordinary-access');
          return new Response(bytes, { headers: ${JSON.stringify(headers())} });
        };
        assert.deepEqual(await downloadSkillArtifact('sub-1', ${JSON.stringify(artifact)}, 'ordinary-access'), bytes);
      `], { env: { ...process.env, SEP_BASE_URL: baseUrl }, stdio: 'pipe' })
    })
  }

  it('blocks real HTTP redirects before a second endpoint can receive the access token', async t => {
    let requests = 0
    const server = createServer((_request, response) => {
      requests++
      response.writeHead(302, { Location: '/capture' })
      response.end()
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    t.after(async () => {
      server.closeAllConnections()
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
    })
    const address = server.address()
    assert.ok(address && typeof address !== 'string')
    const realFetch = globalThis.fetch
    globalThis.fetch = async (_input, init) => realFetch(`http://127.0.0.1:${address.port}${artifact.downloadPath}`, init)
    await assert.rejects(downloadSkillArtifact('sub-1', artifact, 'access'))
    assert.equal(requests, 1)
  })
})
