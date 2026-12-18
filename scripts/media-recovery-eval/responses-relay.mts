import { randomBytes } from 'node:crypto'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { z } from '../../node_modules/zod/index.js'

export type ModelAccess = { url: string; credential: string }

const responsesRequest = z.object({ model: z.string(), input: z.array(z.unknown()), stream: z.literal(true), store: z.literal(false) }).passthrough()

export async function readJson(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const data of request) {
    const chunk = Buffer.from(data)
    size += chunk.length
    if (size > 4 * 1024 * 1024) throw new Error('Evaluation request too large')
    chunks.push(chunk)
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}

export async function listen(server: ReturnType<typeof createServer>) {
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Could not bind the evaluation listener')
  return { url: `http://127.0.0.1:${address.port}`,
    close: () => new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections() }) }
}

function fail(response: ServerResponse, status: number, message: string) {
  response.writeHead(status, { 'Content-Type': 'application/json' })
  response.end(JSON.stringify({ error: { message } }))
}

export async function startResponsesRelay(access: ModelAccess, modelId: string, budget: number) {
  const credential = randomBytes(24).toString('hex')
  let requests = 0
  const server = createServer(async (request, response) => {
    if (request.method !== 'POST' || request.url !== '/v1/responses' || request.headers.authorization !== `Bearer ${credential}`) {
      fail(response, 403, 'Invalid evaluation relay request.'); return
    }
    const controller = new AbortController()
    response.once('close', () => controller.abort())
    try {
      const payload = responsesRequest.parse(await readJson(request))
      if (payload.model !== modelId || requests >= budget) throw new Error('Invalid evaluation request')
      requests++
      const upstream = await fetch(access.url.replace(/\/$/, '') + '/responses', { method: 'POST', redirect: 'error',
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(85_000)]),
        headers: { authorization: 'Bearer ' + access.credential, 'content-type': 'application/json' }, body: JSON.stringify(payload) })
      if (!upstream.ok || !upstream.body) {
        await upstream.body?.cancel()
        fail(response, upstream.ok ? 502 : upstream.status, 'Responses request did not complete.')
        return
      }
      response.writeHead(200, { 'Content-Type': 'text/event-stream' })
      await pipeline(Readable.from(upstream.body), response)
    } catch {
      if (response.destroyed) return
      if (response.headersSent) { response.destroy(); return }
      fail(response, 502, 'Responses request did not complete.')
    }
  })
  const local = await listen(server)
  return { ...local, url: `${local.url}/v1`, credential, requests: () => requests }
}
