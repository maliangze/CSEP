import type { App } from 'electron'
import { mkdirSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import * as identity from '../common/client-identity.json'

export function configureClientProfile(application: Pick<App, 'getPath' | 'setPath' | 'isPackaged'>): void {
  const appData = application.getPath('appData')
  mkdirSync(appData, { recursive: true })
  const parent = realpathSync(appData)
  const profile = join(parent, application.isPackaged ? identity.name : identity.name + '-dev')
  const session = join(profile, 'chromium')
  for (const path of [profile, session]) {
    mkdirSync(path, { recursive: true })
    if (realpathSync(path) !== path) throw new Error('The client profile must not redirect to a different directory.')
  }
  application.setPath('userData', profile)
  application.setPath('sessionData', session)
}
