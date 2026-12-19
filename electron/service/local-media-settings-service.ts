import { lstat, mkdir, mkdtemp, realpath, rmdir } from 'node:fs/promises'
import { join } from 'node:path'
import type { LocalMediaSettings } from '../../src/shared/local-media-settings'
import type { LocalMediaSettingsStore } from '../data/local-media-settings-store'
import { localMediaTarget } from '../domain/local-media-platform'
import { appError } from '../errors/app-error'
import { resolveUnlinkedChild, resolveUnlinkedDirectory } from '../data/workspace-result-path'

export class LocalMediaSettingsService {
  constructor(private readonly store: LocalMediaSettingsStore, private readonly defaultPath: string,
    readonly supported = localMediaTarget(process.platform, process.arch) !== undefined,
    private readonly generatedRoot?: () => Promise<string | undefined>,
    private readonly unified?: () => Promise<{ path: string; custom: boolean } | undefined>) {}

  private async defaults() {
    const root = this.supported ? await this.generatedRoot?.() : undefined
    return { root, path: root ? join(root, '.csep-media-temp') : this.defaultPath }
  }

  async settings(): Promise<LocalMediaSettings> {
    const managed = await this.unified?.()
    if (managed) return { ...managed, supported: this.supported, defaultPath: managed.path }
    const custom = this.supported ? await this.store.read() : null
    const { path } = await this.defaults()
    return { supported: this.supported, path: custom ?? path, defaultPath: path, custom: custom !== null }
  }

  async configure(path: string | null, assertActive: () => void): Promise<LocalMediaSettings> {
    if (!this.supported || await this.unified?.()) throw appError('INVALID_STATE')
    if (path !== null) {
      try {
        path = await realpath(path)
        const probe = await mkdtemp(join(await localDirectory(path), '.csep-write-'))
        await rmdir(probe)
      } catch (cause) {
        throw appError('INVALID_ARGUMENT', { feedback: { reason: 'media-directory-unwritable' }, cause })
      }
    }
    await this.store.write(path, assertActive)
    return this.settings()
  }

  async prepare(): Promise<string> {
    if (!this.supported) throw appError('INVALID_STATE')
    try {
      const managed = await this.unified?.()
      if (managed) return await localDirectory(await resolveUnlinkedDirectory(managed.path))
      const custom = await this.store.read()
      const selected = custom ? { path: custom, root: undefined } : await this.defaults()
      if (selected.root) {
        const parent = await resolveUnlinkedDirectory(selected.root)
        await mkdir(selected.path).catch(error => { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error })
        return localDirectory((await resolveUnlinkedChild(parent, '.csep-media-temp', 'directory')).path)
      }
      if (!custom) await mkdir(selected.path, { recursive: true })
      const actual = await localDirectory(await realpath(selected.path))
      if (custom && actual !== custom) throw new Error('The selected directory has moved.')
      return actual
    } catch (cause) {
      throw appError('INVALID_STATE', { feedback: { reason: 'media-directory-unavailable' }, cause })
    }
  }
}

async function localDirectory(path: string): Promise<string> {
  if (process.platform === 'win32' && !/^[a-z]:\\/i.test(path)) throw new Error('A local drive path is required.')
  if (!(await lstat(path)).isDirectory()) throw new Error('Not a directory.')
  return path
}
