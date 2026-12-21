import { lstat, realpath } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path'
import { isSafeDeliveryPath } from '../domain/arrangement-plan'
import { ResultFilePathError, resultFileSystemError } from '../errors/result-file-path-error'

function inside(relativePath: string): boolean {
  return !!relativePath && relativePath !== '..' && !relativePath.startsWith(`..${sep}`) && !isAbsolute(relativePath)
}

function canonicallyInside(root: string, path: string): boolean {
  // Do not case-fold canonical paths: Windows can have case-sensitive directories.
  return path !== root && path.startsWith(root.endsWith(sep) ? root : root + sep)
}

function samePathSpelling(requested: string, actual: string): boolean {
  return process.platform === 'win32' ? relative(requested, actual) === '' : requested === actual
}

/** Resolve an existing child of a canonical directory without accepting a link or a different parent. */
export async function resolveUnlinkedChild(parent: string, name: string, kind: 'file' | 'directory') {
  if (!name || basename(name) !== name || name === '.' || name === '..') throw new ResultFilePathError('invalidPath')
  const requested = join(parent, name)
  const stat = await lstat(requested)
  if (stat.isSymbolicLink()) throw new ResultFilePathError('link')
  if (kind === 'directory' ? !stat.isDirectory() : !stat.isFile()) throw new ResultFilePathError('notFile')
  const path = await realpath(requested)
  if (dirname(path) === parent && samePathSpelling(requested, path)) return { path, stat }
  if (process.platform === 'win32' && dirname(path) === await realpath(parent)) {
    // Windows may expand an 8.3 name. Require the original entry and the canonical entry to be the same object.
    const actual = await lstat(path)
    if (!actual.isSymbolicLink() && stat.ino !== 0 && actual.ino === stat.ino && actual.dev === stat.dev) return { path, stat }
  }
  throw new ResultFilePathError('outside')
}

/** Only the profile prefix may be an alias. Validate every managed directory below it. */
export async function resolveTaskWorkspace(workspace: string, profile?: string): Promise<string> {
  if (!profile || !isAbsolute(workspace)) return resolveUnlinkedDirectory(workspace)
  const absolute = resolve(workspace)
  const { root } = parse(absolute)
  const parts = absolute.slice(root.length).split(sep)
  const index = parts.findIndex((name, i) => name === 'task-workspaces' && parts[i + 1] === 'v1')
  if (index > 0) {
    const prefix = join(root, ...parts.slice(0, index))
    const canonical = await realpath(profile)
    if (prefix === canonical || await realpath(prefix) === canonical) {
      return resolveUnlinkedDirectory(join(canonical, ...parts.slice(index)))
    }
  }
  return resolveUnlinkedDirectory(absolute)
}

/** Managed paths, unlike configured workspace roots, must not traverse links at any level. */
export async function resolveUnlinkedDirectory(input: string): Promise<string> {
  if (!isAbsolute(input)) throw new ResultFilePathError('invalidPath')
  const absolute = resolve(input)
  const { root } = parse(absolute)
  let current = root
  for (const name of absolute.slice(root.length).split(sep).filter(Boolean)) {
    current = join(current, name)
    const stat = await lstat(current)
    if (stat.isSymbolicLink()) throw new ResultFilePathError('link')
    if (!stat.isDirectory()) throw new ResultFilePathError('notFile')
  }
  const path = await realpath(absolute)
  if (samePathSpelling(absolute, path)) return path
  if (process.platform === 'win32') {
    let canonical = await realpath(root)
    for (const name of absolute.slice(root.length).split(sep).filter(Boolean)) {
      canonical = (await resolveUnlinkedChild(canonical, name, 'directory')).path
    }
    if (canonical === path) return path
  }
  throw new ResultFilePathError('outside')
}

/** Trust the configured workspace root, but reject links within its result paths. */
export async function resolveWorkspaceResult(workspace: string, file: string) {
  if (!workspace) throw new ResultFilePathError('workspaceUnavailable')
  const configured = resolve(workspace)
  let root: string
  try {
    root = await realpath(configured)
    if (!(await lstat(root)).isDirectory()) throw new ResultFilePathError('workspaceUnavailable')
  } catch (error) {
    if (error instanceof ResultFilePathError) throw error
    const mapped = resultFileSystemError(error)
    if (mapped?.reason === 'access') throw mapped
    throw new ResultFilePathError('workspaceUnavailable', error)
  }

  const declared = resolve(configured, file)
  const candidates = [relative(configured, declared), relative(root, declared)]
  if (candidates.includes('')) throw new ResultFilePathError('notFile')
  const suffix = candidates.find(inside)
  try {
    if (!suffix) {
      if (process.platform !== 'win32' || !isAbsolute(file)) throw new ResultFilePathError('outside')
      // An absolute result can spell the workspace using a DOS short name even when workDir spells it in full.
      // Only consider an existing canonical descendant, and still validate the original path without following links.
      const canonical = await realpath(declared).catch(() => null)
      if (!canonical || !canonicallyInside(root, canonical)) throw new ResultFilePathError('outside')
      if (!isSafeDeliveryPath(relative(root, canonical)) || !isSafeDeliveryPath(basename(declared))) {
        throw new ResultFilePathError('invalidPath')
      }
      const parent = await resolveUnlinkedDirectory(dirname(declared))
      const source = await resolveUnlinkedChild(parent, basename(declared), 'file')
      if (source.path !== canonical) throw new ResultFilePathError('outside')
      return { root, ...source }
    }
    if (!isSafeDeliveryPath(suffix)) throw new ResultFilePathError('invalidPath')
    const parts = suffix.split(sep)
    let current = root
    for (const [index, part] of parts.entries()) {
      current = join(current, part)
      const entry = await lstat(current)
      if (entry.isSymbolicLink()) throw new ResultFilePathError('link')
      if (index < parts.length - 1 ? !entry.isDirectory() : !entry.isFile()) throw new ResultFilePathError('notFile')
    }
    const path = await realpath(current)
    if (!canonicallyInside(root, path)) throw new ResultFilePathError('outside')
    if (isAbsolute(file) && await realpath(declared) !== path) throw new ResultFilePathError('outside')
    const stat = await lstat(path)
    if (stat.isSymbolicLink()) throw new ResultFilePathError('link')
    if (!stat.isFile()) throw new ResultFilePathError('notFile')
    return { root, path, stat }
  } catch (error) {
    throw resultFileSystemError(error) ?? error
  }
}
