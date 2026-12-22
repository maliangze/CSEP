import * as assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, realpathSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import type { App } from 'electron'
import { configureNativeCandidatePaths, configureNativeDevelopmentPaths } from './native-candidate-paths'

function fixture(t: TestContext, isPackaged = true) {
  const appData = realpathSync(mkdtempSync(join(tmpdir(), 'csep-candidate-profile-')))
  t.after(() => rmSync(appData, { recursive: true }))
  const paths = new Map<string, string>()
  const app = {
    isPackaged, getPath: () => appData, setPath: (name: string, path: string) => { paths.set(name, path) },
  } satisfies Pick<App, 'isPackaged' | 'getPath' | 'setPath'>
  return { app, appData, paths, profile: join(appData, 'CSEP-Native-Chat-Schedule-Candidate') }
}

test('only explicit native development isolates schedules and Chromium, never changing the installed profile', t => {
  const development = fixture(t, false)
  const packaged = fixture(t)
  configureNativeDevelopmentPaths(packaged.app, 'inherited')
  configureNativeDevelopmentPaths(development.app, undefined)
  assert.equal(packaged.paths.size + development.paths.size, 0)
  const profile = join(development.appData, 'CSEP-Native-Development')
  for (const value of ['invalid', join(development.appData, 'resources')]) {
    configureNativeDevelopmentPaths(development.app, value)
    assert.equal(development.paths.get('userData'), profile)
    assert.equal(development.paths.get('sessionData'), join(profile, 'chromium'))
  }
})

test('packaged candidate uses a separate data and Chromium profile and supports restarting', t => {
  const { app, appData, paths, profile } = fixture(t)
  const previous = join(appData, 'CSEP-Native-Chat-Candidate-v1', 'chromium')
  mkdirSync(previous, { recursive: true })
  configureNativeCandidatePaths(app, 'win32')
  configureNativeCandidatePaths(app, 'win32')
  assert.equal(paths.get('userData'), profile)
  assert.equal(paths.get('sessionData'), join(profile, 'chromium'))
  assert.equal(realpathSync(join(profile, 'chromium')), join(profile, 'chromium'))
  assert.equal(realpathSync(previous), previous)
})

test('candidate aborts before setting any app path when the profile is a junction', t => {
  const { app, appData, paths, profile } = fixture(t)
  const other = join(appData, 'production-profile-fixture')
  mkdirSync(other)
  symlinkSync(other, profile, 'junction')
  assert.throws(() => configureNativeCandidatePaths(app, 'win32'), /must not redirect/)
  assert.equal(paths.size, 0)
})

test('candidate also rejects a redirected Chromium profile before assigning paths', t => {
  const { app, appData, paths, profile } = fixture(t)
  const other = join(appData, 'production-session-fixture')
  mkdirSync(other)
  mkdirSync(profile)
  symlinkSync(other, join(profile, 'chromium'), 'junction')
  assert.throws(() => configureNativeCandidatePaths(app, 'win32'), /must not redirect/)
  assert.equal(paths.size, 0)
})

test('candidate profile is unavailable to dev and non-Windows runs', t => {
  const development = fixture(t, false)
  const packaged = fixture(t)
  assert.throws(() => configureNativeCandidatePaths(development.app, 'win32'), /packaged Windows/)
  assert.throws(() => configureNativeCandidatePaths(packaged.app, 'darwin'), /packaged Windows/)
  assert.equal(development.paths.size + packaged.paths.size, 0)
})
