import { canUseSkillVersion } from '../../common/platform/skill-version-policy'
import { createHash } from 'node:crypto'
import { lstat, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, join, resolve, toNamespacedPath } from 'node:path'
import type { SkillVersionStore } from '../../data/skill-version-store'
import { WriteChain } from '../../data/write-chain'
import { getEmployeeSkills, previewSkill, type SkillVersion } from '../../common/platform/platform-api'
import { employeeRuntimeSkillSchema, type EmployeeRuntimeSkill, type PreparedEmployeeSkill } from '../../common/platform/employee-runtime-contract'
import { downloadSkillArtifact } from '../../common/platform/skill-artifact-api'
import { skillArtifactSchema, skillArtifactNameSchema, skillNameComparisonKey, type SkillArtifactAvailable } from '../../common/platform/skill-artifact-contract'
import { z } from 'zod'
import { AppError } from '../../errors/app-error'
import { parseSkillMarkdown, validatedSkillMarkdown, approvedPackageBody, matchesApprovedSkillMarkdown } from './skill-package-parser'
import { logger } from '../../common/logger'
import { matchesSkillInstallationManifest, skillCacheIdentitySchema, skillInstallationKey, skillArtifactCacheKey, type SkillCacheIdentity } from './skill-install-layout'
import { assertSkillFilePaths } from './skill-file-paths'
import { readSkillZip, packageCache, packageManifestName, packageSha256, safePackagePath, verifyPackageCache, assertSkillPathParents, type SkillPackageFile } from './skill-package-zip'

export interface SkillStoreRequest {
  enterpriseId: string
  subscriptionId: string
  employeeId: string
  memberId?: string
  accessToken: string
  runtimeSkills?: readonly EmployeeRuntimeSkill[]
  skillArtifactProtocolVersion?: 1
  isCurrent?: () => boolean
}

export interface SkillStoreResult {
  skillPaths: string[]
  skills: PreparedEmployeeSkill[]
}

const metadataSchema = z.object({
  subscriptionId: z.string().min(1),
  skills: z.array(z.object({
    capability: z.object({ id: z.string().min(1), name: z.string().min(1), description: z.string().nullable(), type: z.literal('SKILL') }),
    currentVersion: z.object({
      id: z.string().min(1), capabilityId: z.string().min(1), scope: z.string(), status: z.string(),
      version: z.string().min(1), ownerId: z.string().nullable().optional(),
      parentVersionId: z.string().nullable().optional(),
    }).nullable(),
    versions: z.array(z.object({
      id: z.string().min(1), capabilityId: z.string().min(1), scope: z.string(), status: z.string(),
      version: z.string().min(1), ownerId: z.string().nullable().optional(),
      parentVersionId: z.string().nullable().optional(),
    })),
  })),
})

type SkillMetadata = z.infer<typeof metadataSchema>['skills'][number]

function checkCurrent(input: SkillStoreRequest): void {
  if (input.isCurrent && !input.isCurrent()) throw new Error('Employee preparation scope changed.')
}

async function createSkillStagingDirectory(parent: string, prefix = '.staging-'): Promise<string> {
  assertSkillPathParents(parent)
  assertSkillFilePaths([parent], [`${prefix}XXXXXX`])
  await mkdir(toNamespacedPath(parent), { recursive: true, mode: 0o700 })
  assertSkillPathParents(parent)
  // Keep staging outside version directories; mkdtemp needs explicit long-path support on Windows.
  const temporary = await mkdtemp(toNamespacedPath(join(parent, prefix)))
  // Integrity checks and snapshots use ordinary absolute paths.
  return join(parent, basename(temporary))
}

export async function publishSkillDirectory(
  source: string,
  target: string,
  verifyExisting: () => Promise<void>,
  move: typeof rename = rename,
): Promise<void> {
  try {
    await move(toNamespacedPath(source), toNamespacedPath(target))
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    let collision = code === 'EEXIST' || code === 'ENOTEMPTY'
    if (code === 'EPERM') {
      try {
        const destination = await lstat(toNamespacedPath(target))
        collision = destination.isDirectory() && !destination.isSymbolicLink()
      } catch {
        collision = false
      }
    }
    if (!collision) throw error
    await verifyExisting()
  }
}

function fallbackName(capabilityId: string): string {
  if (skillArtifactNameSchema.safeParse(capabilityId).success) return capabilityId
  return `skill-${createHash('sha256').update(capabilityId).digest('hex').slice(0, 24)}`
}

function skillEntry(content: string, skill: SkillMetadata): { content: string; name: string; description: string } {
  const parsed = parseSkillMarkdown(content)
  const hasFrontmatter = parsed.hasFrontmatter
  const fallback = {
    name: fallbackName(skill.capability.id),
    description: skill.capability.description?.trim() || skill.capability.name,
  }
  const metadata = validatedSkillMarkdown(content, fallback).metadata
  const entry = hasFrontmatter ? content : `---\nname: ${JSON.stringify(metadata.name)}\ndescription: ${JSON.stringify(metadata.description)}\n---\n\n${content}`
  validatedSkillMarkdown(entry, fallback)
  return { content: entry, name: metadata.name, description: metadata.description }
}

function safeSegment(value: string): string {
  if (value === '.' || value === '..' || !/^[A-Za-z0-9._-]{1,128}$/.test(value)) throw new Error('Invalid subscription runtime identifier.')
  return value
}

function approvedEntry(bytes: Buffer, artifact: SkillArtifactAvailable, approvedContent: string, validatePaths: (paths: readonly string[]) => void): { content: string; name: string; description: string; files: SkillPackageFile[] } {
  if (bytes.length !== artifact.byteLength || packageSha256(bytes) !== artifact.artifactSha256) {
    throw new Error('Approved skill artifact integrity mismatch.')
  }
  validatePaths([artifact.entryPath])
  const files = artifact.format === 'zip' ? readSkillZip(bytes, artifact, validatePaths) : [{ path: 'SKILL.md', bytes }]
  const entry = files.find(file => file.path === artifact.entryPath)
  if (!entry || packageSha256(entry.bytes) !== artifact.entrySha256 ||
    artifact.format === 'single-file' && (artifact.entryPath !== 'SKILL.md' || artifact.fileCount !== 1)) {
    throw new Error('Approved skill artifact integrity mismatch.')
  }
  let content: string
  try { content = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(entry.bytes) }
  catch { throw new Error('Approved skill entry is not valid UTF-8.') }
  const fallback = { name: artifact.installationDirectory, description: `Instructions for ${artifact.installationDirectory}` }
  const parsed = validatedSkillMarkdown(content, fallback)
  const metadata = parsed.metadata
  if (content !== approvedContent && !matchesApprovedSkillMarkdown(content, approvedContent)
    && !(artifact.format === 'zip' && approvedPackageBody(content) === approvedContent)) {
    logger.child('skill-packages').warn('approved skill content comparison failed', {
      capabilityId: artifact.capabilityId, versionId: artifact.versionId, format: artifact.format,
      approvedContentSha256: artifact.approvedContentSha256, entrySha256: artifact.entrySha256,
      approvedByteLength: Buffer.byteLength(approvedContent, 'utf8'), entryByteLength: entry.bytes.length,
    })
    throw new AppError('SKILL_CONTENT_MISMATCH', {
      cause: new Error('Approved skill artifact content mismatch.'),
      details: { capabilityId: artifact.capabilityId, versionId: artifact.versionId, format: artifact.format },
    })
  }
  if (!safePackagePath(metadata.name) || skillNameComparisonKey(metadata.name) !== skillNameComparisonKey(artifact.installationDirectory)) throw new Error('Invalid approved skill package directory.')
  // Validate normalized metadata, but install and freeze the exact authenticated bytes.
  return { content, name: metadata.name, description: metadata.description, files }
}

const preparations = new WriteChain()

async function reuseTextSkill(target: string, content: Buffer, manifest: Buffer, rebuild: (path: string) => Buffer): Promise<boolean> {
  assertSkillPathParents(target)
  let directory: Awaited<ReturnType<typeof lstat>>
  try { directory = await lstat(toNamespacedPath(target)) }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw error
  }
  try {
    if (!directory.isDirectory() || directory.isSymbolicLink()) throw new Error()
    for (const [name, expected] of [['SKILL.md', content], ['manifest.json', manifest]] as const) {
      const path = join(target, name)
      const file = await lstat(toNamespacedPath(path))
      if (!file.isFile() || file.isSymbolicLink() || file.nlink !== 1) throw new Error()
      const actual = await readFile(toNamespacedPath(path))
      if (name === 'manifest.json' ? !matchesSkillInstallationManifest(actual, expected, rebuild) : !actual.equals(expected)) throw new Error()
    }
  } catch { throw new Error('Immutable skill entry integrity mismatch.') }
  return true
}

async function reusePackage(packageRoot: string, entryPath: string, cache: Buffer, rebuild: (path: string) => Buffer): Promise<Buffer | undefined> {
  assertSkillPathParents(packageRoot)
  let directory: Awaited<ReturnType<typeof lstat>>
  try { directory = await lstat(toNamespacedPath(packageRoot)) }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
  try {
    const entryFile = join(packageRoot, entryPath)
    if (!directory.isDirectory() || directory.isSymbolicLink()) throw new Error()
    const manifestPath = toNamespacedPath(join(dirname(entryFile), packageManifestName))
    assertSkillPathParents(dirname(entryFile))
    const file = await lstat(manifestPath)
    if (!file.isFile() || file.isSymbolicLink() || file.nlink !== 1) throw new Error()
    const manifest = await readFile(manifestPath)
    if (!matchesSkillInstallationManifest(manifest, cache, rebuild)) throw new Error()
    verifyPackageCache(entryFile, manifest)
    return manifest
  } catch { throw new Error('Immutable skill entry integrity mismatch.') }
}

export class SkillStore {
  private generation = 0
  private readonly revisions = new Map<string, number>()
  constructor(private readonly rootDir: string, private readonly versions?: SkillVersionStore) {}

  prepare(input: SkillStoreRequest): Promise<SkillStoreResult> {
    const generation = this.generation, revision = this.revisions.get(input.subscriptionId)
    const current = { ...input, isCurrent: () => generation === this.generation && revision === this.revisions.get(input.subscriptionId) && (input.isCurrent?.() ?? true) }
    const key = JSON.stringify([resolve(this.rootDir), input.enterpriseId, input.memberId ?? 'anonymous', input.subscriptionId, generation, revision])
    // Each authorization keeps its own input; queued preparations reuse the installed package.
    return preparations.run(key, () => this.install(current))
  }

  invalidate(subscriptionId?: string): void {
    if (subscriptionId) this.revisions.set(subscriptionId, (this.revisions.get(subscriptionId) ?? 0) + 1)
    else { this.generation++; this.revisions.clear() }
  }

  private async artifactEntry(input: SkillStoreRequest, identity: SkillCacheIdentity, artifact: SkillArtifactAvailable, content: string, version: string): Promise<ReturnType<typeof approvedEntry>> {
    const parent = resolve(this.rootDir, 'artifacts-v2')
    const path = join(parent, `${skillArtifactCacheKey(identity, artifact)}.artifact`)
    assertSkillFilePaths([parent], [basename(path), '.artifact-XXXXXX/package'])
    assertSkillPathParents(path)
    let cached = false
    try {
      const file = await lstat(toNamespacedPath(path))
      if (!file.isFile() || file.nlink !== 1 || file.size !== artifact.byteLength) throw new Error('Approved skill artifact integrity mismatch.')
      cached = true
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
    const bytes = cached ? await readFile(toNamespacedPath(path)) : await downloadSkillArtifact(input.subscriptionId, artifact, input.accessToken, { assertCurrent: () => checkCurrent(input) })
    checkCurrent(input)
    const skillRoot = resolve(this.rootDir, 'skills-v2')
    const installationKey = skillInstallationKey(identity, { capabilityId: artifact.capabilityId,
      versionId: `platform-${artifact.versionId}`, version, source: 'approved', sha256: artifact.entrySha256, artifact })
    const roots = [join(skillRoot, installationKey, artifact.installationDirectory), join(skillRoot, '.staging-XXXXXX')]
    const entry = approvedEntry(bytes, artifact, content, paths => assertSkillFilePaths(roots,
      [...paths, join(dirname(artifact.entryPath), packageManifestName), 'manifest.json']))
    if (!cached) {
      const temporary = await createSkillStagingDirectory(parent, '.artifact-')
      try {
        await writeFile(toNamespacedPath(join(temporary, 'package')), bytes, { mode: 0o600, flag: 'wx' })
        checkCurrent(input)
        await rename(toNamespacedPath(join(temporary, 'package')), toNamespacedPath(path))
      } finally { await rm(toNamespacedPath(temporary), { recursive: true, force: true }) }
    }
    return entry
  }

  private async install(input: SkillStoreRequest): Promise<SkillStoreResult> {
    checkCurrent(input)
    const response = metadataSchema.safeParse(await getEmployeeSkills(input.employeeId, input.accessToken))
    checkCurrent(input)
    if (!response.success) throw new Error('Invalid employee skill metadata.')
    const skillsResponse = response.data
    if (skillsResponse.subscriptionId !== input.subscriptionId) throw new Error('The employee skills response does not match the subscription.')
    if (new Set(skillsResponse.skills.map(skill => skill.capability.id)).size !== skillsResponse.skills.length) throw new Error('Duplicate employee skill metadata.')
    let approvedSkills = skillsResponse.skills.filter(
      (skill): skill is SkillMetadata & { currentVersion: NonNullable<SkillMetadata['currentVersion']> } => skill.currentVersion !== null,
    )
    if (input.runtimeSkills) {
      const runtimeSkills = z.array(employeeRuntimeSkillSchema).parse(input.runtimeSkills)
      if (new Set(runtimeSkills.map(skill => skill.capabilityId)).size !== runtimeSkills.length) throw new Error('Duplicate runtime skill.')
      approvedSkills = runtimeSkills.map(runtime => {
        const metadata = skillsResponse.skills.find(skill => skill.capability.id === runtime.capabilityId)
        const version = metadata && [metadata.currentVersion, ...metadata.versions].find(version => version?.id === runtime.versionId)
        if (!metadata || !version || version.capabilityId !== runtime.capabilityId || version.version !== runtime.version || !canUseSkillVersion(version, input.memberId ?? '')) {
          throw new Error('Runtime skill version is not approved or is no longer available.')
        }
        return { ...metadata, capability: { ...metadata.capability, name: runtime.name, description: runtime.description }, currentVersion: version }
      })
    }
    const cacheIdentity = skillCacheIdentitySchema.parse({ layoutVersion: 2,
      enterpriseId: safeSegment(input.enterpriseId), memberId: input.memberId === undefined ? null : safeSegment(input.memberId),
      subscriptionId: safeSegment(input.subscriptionId), employeeId: safeSegment(input.employeeId) })
    const skillRoot = resolve(this.rootDir, 'skills-v2')
    checkCurrent(input)
    assertSkillFilePaths([skillRoot], ['.staging-XXXXXX'])
    assertSkillPathParents(skillRoot)
    const paths: string[] = []
    const installed: PreparedEmployeeSkill[] = []
    for (const skill of approvedSkills) {
      checkCurrent(input)
      const scope = input.memberId ? { enterpriseId: input.enterpriseId, memberId: input.memberId } : null
      const selection = scope && this.versions ? (await this.versions.selections(scope, input.subscriptionId))[skill.capability.id] : undefined
      const selected = selection?.versionId ?? null
      const selectedVersion = selected && scope && this.versions
        ? await this.versions.load(scope, input.subscriptionId, skill.capability.id, selected)
        : null
      const isOwnerLocalVersion = Boolean(input.memberId && selectedVersion?.localSubmissionId)
      const selectedMetadataBeforeInstall = selectedVersion
        ? skillsResponse.skills.flatMap(item => item.capability.id === skill.capability.id
          ? [item.currentVersion, ...item.versions] : []).find(version => version?.id === selectedVersion.baseSkillVersionId)
        : undefined
      const isPersonalSelection = isOwnerLocalVersion || selectedMetadataBeforeInstall?.scope === 'PERSONAL' || selectedVersion?.sourceScope === 'PERSONAL'
      const isAutomaticSelection = !isPersonalSelection && (!selected || selected.startsWith('platform-') &&
        (!selectedVersion || selected === `platform-${selectedVersion.baseSkillVersionId}`))
      if (selected && !isAutomaticSelection && !isOwnerLocalVersion && (
        !selectedVersion || selected !== `platform-${selectedVersion.baseSkillVersionId}` ||
        selectedMetadataBeforeInstall?.scope !== 'PERSONAL' || !canUseSkillVersion(selectedMetadataBeforeInstall, input.memberId ?? '')
      )) throw new Error('Selected skill version is not approved or is no longer available.')
      if (!canUseSkillVersion(skill.currentVersion, input.memberId ?? '') && !isOwnerLocalVersion) continue
      const platformVersionId = `platform-${skill.currentVersion.id}`
      const cachedPlatform = scope && this.versions
        ? await this.versions.load(scope, input.subscriptionId, skill.capability.id, platformVersionId)
        : null
      const runtimeSkill = input.runtimeSkills?.find(runtime => runtime.capabilityId === skill.capability.id)
      if (input.skillArtifactProtocolVersion === 1 && runtimeSkill?.artifact === undefined) {
        throw new Error('Negotiated approved skill artifact descriptor is missing.')
      }
      if (runtimeSkill?.artifact !== undefined) {
        const artifact = skillArtifactSchema.parse(runtimeSkill.artifact)
        if (artifact.status !== 'AVAILABLE') throw new Error('Approved skill artifact is BLOCKED; preparation cannot continue.')
        if (artifact.capabilityId !== runtimeSkill.capabilityId || artifact.versionId !== runtimeSkill.versionId ||
          artifact.approvedContentSha256 !== createHash('sha256').update(runtimeSkill.content).digest('hex')) {
          throw new Error('Approved skill artifact identity or content mismatch.')
        }
        const entry = await this.artifactEntry(input, cacheIdentity, artifact, runtimeSkill.content, runtimeSkill.version)
        checkCurrent(input)
        if (!isPersonalSelection) {
          const versionKey = skillInstallationKey(cacheIdentity, { capabilityId: skill.capability.id,
            versionId: platformVersionId, version: runtimeSkill.version, source: 'approved', sha256: artifact.entrySha256, artifact })
          const parent = join(skillRoot, versionKey)
          const packageRoot = join(parent, entry.name)
          const target = join(packageRoot, dirname(artifact.entryPath))
          const snapshot: PreparedEmployeeSkill = {
            capabilityId: skill.capability.id, versionId: platformVersionId, baseSkillVersionId: artifact.versionId,
            version: runtimeSkill.version, source: 'approved', name: entry.name, description: entry.description,
            content: entry.content, sha256: artifact.entrySha256, path: target, artifact,
          }
          checkCurrent(input)
          const buildPackage = (path: string) => {
            const identity = { ...snapshot, path, cacheIdentity }
            const installedFiles = artifact.format === 'single-file'
              ? [...entry.files, { path: 'manifest.json', bytes: Buffer.from(JSON.stringify(identity)) }]
              : entry.files
            const cache = Buffer.from(JSON.stringify({ ...identity, ...packageCache(installedFiles, artifact.entryPath) }))
            return { installedFiles, cache }
          }
          const { installedFiles, cache } = buildPackage(target)
          const reuse = () => reusePackage(packageRoot, artifact.entryPath, cache, path => buildPackage(path).cache)
          assertSkillFilePaths([packageRoot, join(skillRoot, '.staging-XXXXXX')],
            [...installedFiles.map(file => file.path), join(dirname(artifact.entryPath), packageManifestName)])
          let published = await reuse()
          if (!published) {
            assertSkillPathParents(parent)
            await mkdir(toNamespacedPath(parent), { recursive: true, mode: 0o700 })
            assertSkillPathParents(parent)
            const temporary = await createSkillStagingDirectory(dirname(parent))
            try {
              for (const file of installedFiles) {
                const path = join(temporary, file.path)
                if (file.directory) { await mkdir(toNamespacedPath(path), { recursive: true, mode: 0o700 }); continue }
                await mkdir(toNamespacedPath(dirname(path)), { recursive: true, mode: 0o700 })
                await writeFile(toNamespacedPath(path), file.bytes, { mode: 0o600, flag: 'wx' })
              }
              const stagedEntry = join(temporary, artifact.entryPath)
              await writeFile(toNamespacedPath(join(dirname(stagedEntry), packageManifestName)), cache, { mode: 0o600, flag: 'wx' })
              verifyPackageCache(stagedEntry, cache)
              checkCurrent(input)
              await publishSkillDirectory(temporary, packageRoot, async () => {
                published = await reuse()
                if (!published) throw new Error('Immutable skill entry integrity mismatch.')
              })
            } finally { await rm(toNamespacedPath(temporary), { recursive: true, force: true }) }
          }
          checkCurrent(input)
          if (scope && this.versions) {
            await this.versions.savePlatform(scope, { subscriptionId: input.subscriptionId, employeeId: input.employeeId,
              capabilityId: skill.capability.id, baseSkillVersionId: artifact.versionId, sourceScope: skill.currentVersion.scope as 'PLATFORM' | 'ENTERPRISE' | 'PERSONAL', version: runtimeSkill.version, content: runtimeSkill.content })
            checkCurrent(input)
            await this.versions.selectDefault(scope, input.subscriptionId, skill.capability.id, platformVersionId, selection ?? null)
          }
          checkCurrent(input)
          paths.push(target)
          installed.push(artifact.format === 'zip' ? { ...snapshot, packageManifestSha256: packageSha256(published ?? cache) } : snapshot)
          continue
        }
      }
      const platformContent = runtimeSkill ? runtimeSkill.content : cachedPlatform?.content.trim()
        ? cachedPlatform.content
        : isOwnerLocalVersion
          ? null
          : await this.resolveSkillContent(skill, input.accessToken)
      checkCurrent(input)
      const platform = scope && this.versions && platformContent !== null
        ? (cachedPlatform && cachedPlatform.content === platformContent ? cachedPlatform : await this.versions.savePlatform(scope, {
          subscriptionId: input.subscriptionId,
          employeeId: input.employeeId,
          capabilityId: skill.capability.id,
          baseSkillVersionId: skill.currentVersion.id,
          sourceScope: skill.currentVersion.scope as 'PLATFORM' | 'ENTERPRISE' | 'PERSONAL',
          version: skill.currentVersion.version,
          content: platformContent,
        }))
        : null
      checkCurrent(input)
      const activeVersionId = (isAutomaticSelection ? platform?.versionId : selected) ?? platform?.versionId ?? null
      const activeVersion = (isAutomaticSelection || selectedVersion?.versionId === platform?.versionId ? platform : selectedVersion) ?? (activeVersionId && scope && this.versions
        ? await this.versions.load(scope, input.subscriptionId, skill.capability.id, activeVersionId)
        : null)
      const availableVersions: SkillVersion[] = [skill.currentVersion, ...skill.versions,
        ...skillsResponse.skills.flatMap(item => item.capability.id === skill.capability.id && item.currentVersion ? [item.currentVersion] : [])]
      const selectedMetadata = activeVersion
        ? availableVersions.find(version => version.id === activeVersion.baseSkillVersionId)
        : null
      if (selected && (!activeVersion || (!isOwnerLocalVersion && !isAutomaticSelection && (
        selected !== `platform-${activeVersion.baseSkillVersionId}` ||
        !selectedMetadata ||
        !canUseSkillVersion(selectedMetadata, input.memberId ?? '')
      )))) {
        throw new Error('Selected skill version is not approved or is no longer available.')
      }
      // Personal versions track their public ancestor; a personal version ID is not a public update.
      let baseline = selectedMetadata
      const seen = new Set<string>()
      while (baseline?.scope === 'PERSONAL' && baseline.parentVersionId && !seen.has(baseline.id)) {
        seen.add(baseline.id)
        const parentId = baseline.parentVersionId
        baseline = availableVersions.find(version => version.id === parentId)
        if (!baseline) break
      }
      const publicBaseId = baseline?.id ?? selectedMetadata?.parentVersionId ?? selectedVersion?.baseSkillVersionId
      if (scope && this.versions && platform && activeVersion && !isAutomaticSelection && publicBaseId !== platform.baseSkillVersionId) {
        checkCurrent(input)
        await this.versions.markPending(scope, input.subscriptionId, skill.capability.id, platform.versionId)
      }
      const content = selected ? activeVersion?.content : platform?.content ?? platformContent
      if (!content?.trim()) throw new Error('Approved skill entry is empty or unavailable.')
      const entry = skillEntry(content, skill)
      if (!safePackagePath(entry.name)) throw new Error('Invalid skill installation directory.')
      const versionId = activeVersion?.versionId ?? platform?.versionId ?? `platform-${skill.currentVersion.id}`
      const version = activeVersion?.version ?? platform?.version ?? skill.currentVersion.version
      const sha256 = createHash('sha256').update(entry.content).digest('hex')
      const versionKey = skillInstallationKey(cacheIdentity, { capabilityId: safeSegment(skill.capability.id),
        versionId, version, source: isPersonalSelection ? 'owner-local' : 'approved', sha256 })
      const parent = join(skillRoot, versionKey)
      const target = join(parent, entry.name)
      const snapshot: PreparedEmployeeSkill = {
        capabilityId: skill.capability.id, versionId,
        baseSkillVersionId: activeVersion?.baseSkillVersionId ?? skill.currentVersion.id,
        version, source: isPersonalSelection ? 'owner-local' : 'approved',
        name: entry.name, description: entry.description, content: entry.content, sha256, path: target,
      }
      checkCurrent(input)
      const contentBytes = Buffer.from(entry.content, 'utf8')
      const buildManifest = (path: string) => Buffer.from(JSON.stringify({ ...snapshot, path, cacheIdentity }), 'utf8')
      const manifest = buildManifest(target)
      assertSkillFilePaths([target, join(skillRoot, '.staging-XXXXXX')], ['SKILL.md', 'manifest.json'])
      if (!await reuseTextSkill(target, contentBytes, manifest, buildManifest)) {
        checkCurrent(input)
        assertSkillPathParents(parent)
        await mkdir(toNamespacedPath(parent), { recursive: true })
        assertSkillPathParents(parent)
        const temporary = await createSkillStagingDirectory(dirname(parent))
        try {
          await writeFile(toNamespacedPath(join(temporary, 'SKILL.md')), contentBytes, { mode: 0o600 })
          await writeFile(toNamespacedPath(join(temporary, 'manifest.json')), manifest, { mode: 0o600 })
          checkCurrent(input)
          await publishSkillDirectory(temporary, target, async () => {
            if (!await reuseTextSkill(target, contentBytes, manifest, buildManifest)) throw new Error('Immutable skill entry integrity mismatch.')
          })
        } finally {
          // Only this operation's private staging tree can be deleted; published paths stay alive.
          await rm(toNamespacedPath(temporary), { recursive: true, force: true })
        }
      }
      checkCurrent(input)
      if (scope && this.versions && platform && isAutomaticSelection) {
        await this.versions.selectDefault(scope, input.subscriptionId, skill.capability.id, platform.versionId, selection ?? null)
      }
      checkCurrent(input)
      paths.push(target)
      installed.push(snapshot)
    }
    return { skillPaths: paths, skills: installed }
  }

  private async resolveSkillContent(skill: SkillMetadata, accessToken: string): Promise<string | null> {
    if (!skill.currentVersion?.id) return null
    const preview = await previewSkill(skill.currentVersion.id, accessToken)
    if (!preview || typeof preview.content !== 'string' || !preview.content.trim()) throw new Error('Approved skill preview is empty or unavailable.')
    return preview.content
  }
}

