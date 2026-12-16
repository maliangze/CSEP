import { lstatSync, mkdirSync, realpathSync } from 'node:fs'
import { isAbsolute, join, resolve } from 'node:path'
import type { App } from 'electron'
import * as identity from './native-candidate-identity.json'

function ensureDirectory(path: string): void {
  try { mkdirSync(path) } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
  }
  if (!lstatSync(path).isDirectory() || realpathSync(path) !== path) {
    throw new Error('Candidate profile must not redirect to another directory.')
  }
}

export function configureNativeCandidatePaths(application: Pick<App, 'isPackaged' | 'getPath' | 'setPath'>, platform: NodeJS.Platform): void {
  if (platform !== 'win32' || !application.isPackaged) throw new Error('Candidate profile requires a packaged Windows app.')
  configureProfile(application, identity.profileDirectory)
}

export function configureNativeDevelopmentPaths(application: Pick<App, 'isPackaged' | 'getPath' | 'setPath'>, resources: string | undefined): void {
  if (application.isPackaged || resources === undefined) return
  configureProfile(application, 'CSEP-Native-Development')
}

function configureProfile(application: Pick<App, 'getPath' | 'setPath'>, directory: string): void {
  const appData = application.getPath('appData')
  if (!isAbsolute(appData)) throw new Error('Candidate profile requires an absolute app data path.')
  const profile = join(resolve(realpathSync(appData)), directory)
  const session = join(profile, 'chromium')
  ensureDirectory(profile)
  ensureDirectory(session)
  application.setPath('userData', profile)
  application.setPath('sessionData', session)
}
