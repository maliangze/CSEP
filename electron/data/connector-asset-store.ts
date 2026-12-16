import { createHash, randomUUID } from 'node:crypto'
import { access, chmod, lstat, mkdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { constants } from 'node:fs'
import { dirname, isAbsolute, join, relative, sep } from 'node:path'
import { unzipSync } from 'fflate'
import type { ConnectorDependency } from '../domain/connector-dependencies'
import { WriteChain } from './write-chain'

const writes = new WriteChain()
const hash = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex')

export class ConnectorAssetStore {
  readonly directory: string
  constructor(userDataDir: string, readonly component: Omit<ConnectorDependency, 'id'> & { id: ConnectorDependency['id'] | 'douyin' | 'cad-toolbox' },
    private readonly selectOnly = false, private readonly rawBinary = false) {
    const names = component.files.map(file => file.name)
    if (new Set(names).size !== names.length || names.some(name => isAbsolute(name) || name.includes('\\') || name.includes(':') ||
        name.includes('\0') || name.split('/').some(part => !part || part === '.' || part === '..'))) throw new Error('Unsafe connector file path')
    this.directory = join(userDataDir, 'connector-runtime', component.id, component.sha256)
  }
  path(name: string): string {
    if (!this.component.files.some(file => file.name === name)) throw new Error('Unknown connector file')
    return join(this.directory, name)
  }
  async ready(): Promise<boolean> {
    try {
      if (!(await lstat(this.directory)).isDirectory() || (await lstat(this.directory)).isSymbolicLink()) return false
      const root = await realpath(this.directory)
      for (let start = 0; start < this.component.files.length; start += 8) {
        const valid = await Promise.all(this.component.files.slice(start, start + 8).map(async file => {
          const path = join(this.directory, file.name)
          const metadata = await lstat(path)
          if (relative(root, await realpath(path)).split(sep).join('/') !== file.name) return false
          if (!metadata.isFile() || metadata.isSymbolicLink() || metadata.size !== file.bytes || hash(await readFile(path)) !== file.sha256) return false
          if (process.platform !== 'win32' && (file.name === this.component.binary || file.executable)) {
            try { await access(path, constants.X_OK) } catch { return false }
          }
          return true
        }))
        if (valid.includes(false)) return false
      }
      return true
    } catch (error) {
      if (['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) return false
      throw error
    }
  }
  async install(archive: Uint8Array, signal: AbortSignal): Promise<void> {
    if (archive.length !== this.component.bytes || hash(archive) !== this.component.sha256) throw new Error('Connector archive checksum mismatch')
    // Only declared regular files are materialized, with bounded expansion.
    const expected = new Map(this.component.files.map(file => [file.archivePath ?? file.name, file]))
    if (expected.size !== this.component.files.length) throw new Error('Duplicate connector archive path')
    const seen = new Set<string>()
    const contents = this.rawBinary ? { [this.component.binary]: archive } : unzipSync(archive, { filter: entry => {
      const file = expected.get(entry.name)
      if (!file && this.selectOnly) return false
      if (!file || seen.has(entry.name) || entry.originalSize !== file.bytes) throw new Error('Unexpected connector archive entry')
      seen.add(entry.name)
      return true
    } })
    for (const file of this.component.files) {
      const bytes = contents[file.archivePath ?? file.name]
      if (!bytes || bytes.length !== file.bytes || hash(bytes) !== file.sha256) throw new Error('Connector file checksum mismatch')
    }
    await writes.run(this.directory, async () => {
      signal.throwIfAborted()
      if (await this.ready()) return
      const temporary = `${this.directory}.${randomUUID()}.tmp`
      const previous = `${this.directory}.${randomUUID()}.old`
      let moved = false
      await mkdir(temporary, { recursive: true, mode: 0o700 })
      try {
        for (const file of this.component.files) {
          const path = join(temporary, file.name)
          const executable = file.name === this.component.binary || file.executable
          await mkdir(dirname(path), { recursive: true, mode: 0o700 })
          await writeFile(path, contents[file.archivePath ?? file.name], { flag: 'wx', mode: executable ? 0o700 : 0o600 })
          if (executable) await chmod(path, 0o700)
        }
        signal.throwIfAborted()
        try { await rename(this.directory, previous); moved = true } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
        }
        try { await rename(temporary, this.directory) } catch (error) {
          if (moved) await rename(previous, this.directory)
          throw error
        }
      } finally {
        await rm(temporary, { recursive: true, force: true })
      }
      if (moved) await rm(previous, { recursive: true, force: true })
    })
  }
}
