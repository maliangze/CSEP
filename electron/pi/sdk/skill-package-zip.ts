import { lstatSync, readFileSync, readdirSync, realpathSync } from 'node:fs'
import { dirname, join, resolve, toNamespacedPath } from 'node:path'
import { z } from 'zod'
import { isSafeSkillPathComponent, type SkillArtifactAvailable } from '../../common/platform/skill-artifact-contract'
import { AppError } from '../../errors/app-error'
import { logger } from '../../common/logger'

import { packageManifestName, packageSha256, safePackagePath as isSafePackagePath, SkillZipValidationError, validateSkillZip, type SkillPackageFile } from './skill-zip-validation'

export { packageManifestName, packageSha256, packageCrc32, type SkillPackageFile } from './skill-zip-validation'

export function assertSkillPathParents(path: string): void {
  for (let current = resolve(path); ; current = dirname(current)) {
    try {
      // Node treats a namespaced drive root as a file; only namespace its descendants.
      if (lstatSync(dirname(current) === current ? current : toNamespacedPath(current)).isSymbolicLink()
        && (!['/var', '/tmp', '/etc'].includes(current) || realpathSync(current) !== `/private${current}`)) invalid()
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
    if (dirname(current) === current) break
  }
}

function invalid(): never { throw new Error('Invalid or unsafe approved skill ZIP package.') }

export function safePackagePath(path: string): boolean {
  return isSafePackagePath(path, isSafeSkillPathComponent)
}

/** Authenticated in-memory ZIP reader for the employee skill installer. */
export function readSkillZip(bytes: Buffer, artifact: SkillArtifactAvailable, validatePaths?: (paths: readonly string[]) => void): SkillPackageFile[] {
  const files: SkillPackageFile[] = []
  try {
    validateSkillZip(bytes, artifact, isSafeSkillPathComponent, validatePaths, file => files.push(file))
  } catch (error) {
    if (!(error instanceof SkillZipValidationError)) throw error
    logger.child('skill-package-zip').warn('approved skill ZIP validation failed', { code: error.code, reason: error.reason })
    throw new AppError(error.code, { details: { reason: error.reason } })
  }
  return files
}

const cacheSchema = z.object({
  entryPath: z.string().refine(safePackagePath),
  files: z.array(z.object({ path: z.string().refine(safePackagePath), sha256: z.string().regex(/^[a-f0-9]{64}$/), byteLength: z.number().int().nonnegative().safe() }).strict()).min(1),
  directories: z.array(z.string().refine(safePackagePath)).optional(),
}).passthrough()

export function packageCache(files: readonly SkillPackageFile[], entryPath: string): { entryPath: string; files: Array<{ path: string; sha256: string; byteLength: number }>; directories: string[] } {
  return { entryPath, files: files.filter(file => !file.directory).map(file => ({ path: file.path, sha256: packageSha256(file.bytes), byteLength: file.bytes.length })), directories: files.filter(file => file.directory).map(file => file.path) }
}

export function parsePackageCache(manifestBytes: Buffer) {
  return cacheSchema.parse(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(manifestBytes)))
}

/** Verify every cached attachment and directory, not just SKILL.md, on reuse/reload. */
export function verifyPackageCache(entryFile: string, manifestBytes: Buffer): void {
  const cache = parsePackageCache(manifestBytes)
  const depth = cache.entryPath.split('/').length - 1
  const root = resolve(dirname(entryFile), ...Array.from({ length: depth }, () => '..'))
  assertSkillPathParents(root)
  if (resolve(root, cache.entryPath) !== resolve(entryFile)) invalid()
  const expected = new Map(cache.files.map(file => [file.path, file]))
  const directories = new Set(cache.directories ?? [])
  if (expected.size !== cache.files.length || !expected.has(cache.entryPath)) invalid()
  const manifestPath = join(dirname(entryFile), packageManifestName)
  function walk(path: string, prefix: string): void {
    const stat = lstatSync(toNamespacedPath(path))
    if (!stat.isDirectory() || stat.isSymbolicLink()) invalid()
    for (const name of readdirSync(toNamespacedPath(path))) {
      const fullPath = join(path, name)
      const relative = prefix ? `${prefix}/${name}` : name
      const info = lstatSync(toNamespacedPath(fullPath))
      if (info.isSymbolicLink()) invalid()
      if (info.isDirectory()) {
        if (!directories.has(relative) && !cache.files.some(file => file.path.startsWith(`${relative}/`))
          && ![...directories].some(path => path.startsWith(`${relative}/`))) invalid()
        directories.delete(relative)
        walk(fullPath, relative); continue
      }
      if (!info.isFile()) invalid()
      if (fullPath === manifestPath) { if (!readFileSync(toNamespacedPath(fullPath)).equals(manifestBytes)) invalid(); continue }
      const file = expected.get(relative)
      if (!file || info.size !== file.byteLength || packageSha256(readFileSync(toNamespacedPath(fullPath))) !== file.sha256) invalid()
      expected.delete(relative)
    }
  }
  walk(root, '')
  if (expected.size || directories.size) invalid()
}
