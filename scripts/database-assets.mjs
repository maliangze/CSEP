import { createHash } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

export const databaseRelease = JSON.parse(await readFile(new URL('../resources/database-mcp-release.json', import.meta.url), 'utf8'))

async function downloadVerified(url, hash, expectedBytes, request) {
  const response = await request(url, { signal: AbortSignal.timeout(120000) })
  if (!response.ok || !response.body) throw new Error('Database connector download failed')
  const chunks = []
  let size = 0
  for await (const chunk of response.body) {
    size += chunk.byteLength
    if (size > expectedBytes) throw new Error('Database connector download exceeds expected size')
    chunks.push(chunk)
  }
  const bytes = Buffer.concat(chunks, size)
  if (size !== expectedBytes || createHash('sha256').update(bytes).digest('hex') !== hash) {
    throw new Error('Database connector download checksum mismatch')
  }
  return bytes
}

export async function prepareDatabase(directory, platform, arch, request = fetch) {
  const target = databaseRelease.targets[platform + '-' + arch]
  if (!target) throw new Error('Unsupported database connector platform')
  const [asset, size, hash] = target
  const license = (await readFile(new URL('../resources/database-mcp-LICENSE', import.meta.url), 'utf8')).replaceAll('\r\n', '\n')
  if (createHash('sha256').update(license).digest('hex') !== databaseRelease.licenseSha256) {
    throw new Error('Database connector license checksum mismatch')
  }
  const binary = await downloadVerified(new URL(asset, databaseRelease.origin), hash, size, request)
  await mkdir(directory, { recursive: true })
  const path = join(directory, platform === 'win32' ? 'db-mcp-server.exe' : 'db-mcp-server')
  await writeFile(path, binary, { mode: 0o755 })
  await writeFile(join(directory, 'LICENSE'), license)
  return path
}
