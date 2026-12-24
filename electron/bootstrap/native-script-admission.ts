import { isAbsolute } from 'node:path'
import type { ScheduledNativeScriptPolicy } from '../../src/shared/scheduled-tasks'

// Keep new schedules readable by the last Windows-only schema until rollback is qualified.
export function newScheduleScriptPolicy(available: ScheduledNativeScriptPolicy | undefined): ScheduledNativeScriptPolicy | undefined {
  return available === 'windows-v1' ? available : undefined
}

export function nativeScriptAdmission(options: {
  packaged: boolean
  platform: string
  arch: string
  candidate: boolean
  candidateOptIn?: string
  candidatePins: unknown
  standardPins: unknown
}): { imagePins: NonNullable<unknown>; scheduled: boolean } | undefined {
  if (!options.packaged || options.platform !== 'win32' || options.arch !== 'x64') return undefined
  if (options.standardPins != null) {
    if (options.candidate || options.candidatePins != null) return undefined
    return { imagePins: options.standardPins, scheduled: true }
  }
  if (options.candidatePins == null || options.candidateOptIn !== '1') return undefined
  return { imagePins: options.candidatePins, scheduled: options.candidate }
}

export function macNativePythonAdmitted(options: { packaged: boolean; platform: string; arch: string }): boolean {
  return options.packaged && options.platform === 'darwin' && (options.arch === 'arm64' || options.arch === 'x64')
}

export function nativeScriptJobsAdmitted(options: {
  packaged: boolean
  platform: string
  arch: string
  jobsOptIn?: string
  resourcesPath?: string
}): boolean {
  if (options.platform === 'darwin') {
    if (options.arch !== 'arm64' && options.arch !== 'x64') return false
    return options.packaged ? options.jobsOptIn !== '0' : options.jobsOptIn === '1' &&
      !!options.resourcesPath && isAbsolute(options.resourcesPath)
  }
  return options.platform === 'win32' && options.arch === 'x64' && options.jobsOptIn !== '0'
}

export function developmentNativeScriptTarget(options: {
  packaged: boolean; platform: string; arch: string; resourcesPath?: string
}): 'windows' | 'mac' | undefined {
  if (options.packaged || options.resourcesPath === undefined) return undefined
  if (!isAbsolute(options.resourcesPath)) throw new Error('SEP_NATIVE_SCRIPT_DEV_RESOURCES must be an absolute path.')
  if (options.platform === 'win32' && options.arch === 'x64') return 'windows'
  if (options.platform === 'darwin' && (options.arch === 'arm64' || options.arch === 'x64')) return 'mac'
  throw new Error('Native development scripts require Windows x64 or macOS arm64/x64.')
}
