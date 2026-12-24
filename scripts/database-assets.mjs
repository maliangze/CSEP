import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { lstat, mkdir, readFile, writeFile } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'

export const databaseRelease = JSON.parse(await readFile(new URL('../resources/database-mcp-release.json', import.meta.url), 'utf8'))

async function verifyBinary(body, hash, expectedBytes) {
  const chunks = []
  let size = 0
  for await (const chunk of body) {
    size += chunk.byteLength
    if (size > expectedBytes) throw new Error('Database connector exceeds expected size')
    chunks.push(chunk)
  }
  const bytes = Buffer.concat(chunks, size)
  if (size !== expectedBytes || createHash('sha256').update(bytes).digest('hex') !== hash) {
    throw new Error('Database connector checksum mismatch')
  }
  return bytes
}

async function binarySource(asset, size, request, archiveDirectory) {
  if (archiveDirectory !== undefined) {
    if (!isAbsolute(archiveDirectory)) throw new Error('SEP_DATABASE_ARCHIVE_DIR must be absolute')
    const file = join(archiveDirectory, asset)
    const stat = await lstat(file)
    if (!stat.isFile() || stat.size !== size) throw new Error('Invalid local database connector file or size')
    return createReadStream(file)
  }
  const response = await request(new URL(asset, databaseRelease.origin), { signal: AbortSignal.timeout(120000) })
  if (!response.ok || !response.body) throw new Error('Database connector download failed')
  return response.body
}

export async function prepareDatabase(directory, platform, arch, request = fetch, archiveDirectory = process.env.SEP_DATABASE_ARCHIVE_DIR) {
  const target = databaseRelease.targets[platform + '-' + arch]
  if (!target) throw new Error('Unsupported database connector platform')
  const [asset, size, hash] = target
  const license = (await readFile(new URL('../resources/database-mcp-LICENSE', import.meta.url), 'utf8')).replaceAll('\r\n', '\n')
  if (createHash('sha256').update(license).digest('hex') !== databaseRelease.licenseSha256) {
    throw new Error('Database connector license checksum mismatch')
  }
  const binary = await verifyBinary(await binarySource(asset, size, request, archiveDirectory), hash, size)
  await mkdir(directory, { recursive: true })
  const path = join(directory, platform === 'win32' ? 'db-mcp-server.exe' : 'db-mcp-server')
  await writeFile(path, binary, { mode: 0o755 })
  await writeFile(join(directory, 'LICENSE'), license)
  return path
}
