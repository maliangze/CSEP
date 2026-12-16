import { realpathSync } from 'node:fs'
import { lstat } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path'
import { approvedSkillDirectory, isDeniedSkillPath, managedFilePath } from '../../../pi-extension/guard'
import { PythonFileError, pythonPathKey, pythonRelativePath, skillInputIntegrity, type ScriptInputDirectory } from '../../data/python-file-tree'
import { readPythonFile } from '../../runtime/python-runtime'
import { packageManifestName, packageSha256, parsePackageCache } from './skill-package-zip'
import { isApprovedSkillRead, type ApprovedSkillReadPath, type ToolPolicy } from '../../../pi-extension/guard'
import type { PiSkill } from './pi-coding-agent-adapter'

const skillPrefix = '@skill/'
export type SkillDirectoryAlias = (input: string) => string | undefined

export function isScheduledSkillAlias(path: string): boolean {
  return path.startsWith(skillPrefix)
}

export function isScheduledSkillCacheEntry(path: string, policy: ToolPolicy): boolean {
  if (!policy.applicationDataRoot || !isAbsolute(path) || basename(path).toLowerCase() !== 'skill.md') return false
  const fromCache = relative(join(policy.applicationDataRoot, 'runtime', 'skills-v2'), path)
  return !!fromCache && !isAbsolute(fromCache) && fromCache !== '..' && !fromCache.startsWith(`..${sep}`)
}

export function bindScheduledSkills(skills: readonly PiSkill[], policy: ToolPolicy, scriptDirectories = false) {
  const entries = new Map<string, { description: string; grant: ApprovedSkillReadPath }>()
  for (const skill of skills) {
    if (skill.disableModelInvocation) continue
    const grant = policy.approvedSkillPaths?.find(item => item.entryPath === skill.filePath)
    if (grant && isApprovedSkillRead(grant.entryPath, policy)) entries.set(skill.name, { description: skill.description, grant })
  }
  return {
    prompt: entries.size ? [
      'Use read with the exact @skill/<name> alias below for a matching skill. Do not construct a skill cache path.',
      'For referenced files in an approved skill package, use @skill/<name>/<relative path from the skill entry directory>.',
      'Available skills: ' + JSON.stringify([...entries].map(([name, entry]) => ({ path: skillPrefix + name, description: entry.description }))),
    ].join('\n') : '',
    directoryPrompt: scriptDirectories && [...entries.values()].some(({ grant }) => grant.packageManifestSha256) ? [
      'Script tools can import the complete approved package using inputDirs with @skill/<name>, or a package-root-relative subdirectory using @skill/<name>/<directory>. The copy preserves relative paths under inputs/<name>; do not ask the user to upload the skill files again.',
      'Importable skill packages: ' + JSON.stringify([...entries].filter(([, { grant }]) => grant.packageManifestSha256).map(([name]) => skillPrefix + name)),
    ].join('\n') : '',
    resolveDirectory(input: string): string | undefined {
      if (!isScheduledSkillAlias(input)) return undefined
      const [name, ...parts] = input.slice(skillPrefix.length).split('/')
      if (!name || parts.length && (!pythonRelativePath(parts.join('/')) || parts.some(part => /[\\:]/.test(part)))) return undefined
      const root = entries.get(name)?.grant.packageRoot
      return root && join(root, ...parts)
    },
    describe(input: string) {
      if (!isScheduledSkillAlias(input)) return undefined
      const name = input.slice(skillPrefix.length)
      const entry = entries.get(name)
      return entry && { path: `${input}/SKILL.md`, label: entry.grant.label ?? { name, description: entry.description } }
    },
    resolve(input: string): { path: string; sha256?: string } | 'unavailable' | null {
      const [name, ...parts] = input.slice(skillPrefix.length).split('/')
      if (!name || parts.some(part => !part || part === '.' || part === '..' || /[\\:\0]/.test(part))) return null
      const entry = entries.get(name)
      if (!entry || (parts.length && !entry.grant.packageRoot)) return null
      const { grant } = entry
      const path = parts.length ? join(dirname(grant.entryPath), ...parts) : grant.entryPath
      if (!isApprovedSkillRead(path, { ...policy, approvedSkillPaths: [grant] })) return parts.length ? null : 'unavailable'
      try { if (realpathSync(path) !== path) return parts.length ? null : 'unavailable' } catch { return parts.length ? null : 'unavailable' }
      return { path, ...(path === grant.entryPath && grant.sha256 ? { sha256: grant.sha256 } : {}) }
    },
  }
}

export async function prepareScriptInputDirectory(input: string, policy: ToolPolicy, alias?: SkillDirectoryAlias,
  allowSkills = true): Promise<ScriptInputDirectory> {
  const isAlias = isScheduledSkillAlias(input)
  const candidate = isAlias ? alias?.(input) : input
  const unauthorized = () => new PythonFileError('SKILL_INPUT_NOT_AUTHORIZED', 'This skill directory is not authorized in the current task. Use an advertised @skill alias.')
  if (!candidate || (isAlias && !allowSkills)) throw unauthorized()
  const selected = allowSkills && approvedSkillDirectory(candidate, policy)
  if (!selected) {
    if (isAlias) throw unauthorized()
    const workspacePolicy = { ...policy, fileAccess: 'workspace' as const }
    const path = managedFilePath(candidate, workspacePolicy)
    if (!path || !await lstat(path).then(stat => stat.isDirectory(), () => false)) {
      throw new PythonFileError('PATH_DENIED', 'Directory access denied by task policy. Use a workspace directory or an advertised @skill alias.')
    }
    return { path, authorize: file => managedFilePath(file, workspacePolicy) === file }
  }
  const { path, grant } = selected
  const root = grant.packageRoot!
  const available = () => new PythonFileError('SKILL_INPUT_UNAVAILABLE', 'The approved skill package or requested subdirectory is unavailable. Reload the skill or check the directory name.')
  if (!grant.packageManifestSha256) throw available()
  const authorize = (file: string) => !isDeniedSkillPath(file, file, policy)
  if (!authorize(path)) throw unauthorized()
  const manifest = join(dirname(grant.entryPath), packageManifestName)
  let cache: ReturnType<typeof parsePackageCache>
  try {
    const bytes = await readPythonFile(manifest, 1024 * 1024)
    if (packageSha256(bytes) !== grant.packageManifestSha256) throw skillInputIntegrity()
    cache = parsePackageCache(bytes)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw available()
    throw skillInputIntegrity()
  }
  if (join(root, ...cache.entryPath.split('/')) !== grant.entryPath ||
    cache.files.find(file => file.path === cache.entryPath)?.sha256 !== grant.sha256) throw skillInputIntegrity()

  const prefix = relative(root, path).split(sep).join('/')
  const entries = new Map<string, (typeof cache.files)[number] | 'directory'>()
  const names = new Map<string, string>()
  function add(packagePath: string, value: (typeof cache.files)[number] | 'directory') {
    if (prefix && !packagePath.startsWith(`${prefix}/`)) return
    const suffix = prefix ? packagePath.slice(prefix.length + 1) : packagePath
    const parts = pythonRelativePath(suffix)
    if (!parts) throw new PythonFileError('INPUT_LIMIT_EXCEEDED', 'The skill directory exceeds script input path limits.')
    for (let i = 1; i <= parts.length; i++) {
      const name = parts.slice(0, i).join('/'), key = pythonPathKey(name)
      const entry = i === parts.length ? value : 'directory'
      const previous = entries.get(name)
      if ((names.has(key) && names.get(key) !== name) || (previous && (previous !== 'directory' || entry !== 'directory'))) throw skillInputIntegrity()
      if (!authorize(join(path, ...parts.slice(0, i)))) throw unauthorized()
      names.set(key, name)
      entries.set(name, entry)
    }
  }
  for (const file of cache.files) add(file.path, file)
  for (const directory of cache.directories ?? []) add(directory, 'directory')
  if (prefix && !entries.size && !cache.directories?.includes(prefix)) throw available()
  return { path, authorize, entries }
}
