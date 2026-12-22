import { app } from 'electron'
import * as identity from './native-candidate-identity.json'
import { configureNativeCandidatePaths, configureNativeDevelopmentPaths } from './native-candidate-paths'

declare const __SEP_ISOLATED_NATIVE_CANDIDATE__: boolean

export const isIsolatedNativeCandidate = typeof __SEP_ISOLATED_NATIVE_CANDIDATE__ !== 'undefined' && __SEP_ISOLATED_NATIVE_CANDIDATE__

// The credential vault and instance lock both consume this path at startup.
if (isIsolatedNativeCandidate) {
  configureNativeCandidatePaths(app, process.platform)
  app.setAppUserModelId(identity.appId)
} else if (!app.isPackaged) {
  configureNativeDevelopmentPaths(app, process.env.SEP_NATIVE_SCRIPT_DEV_RESOURCES)
}
