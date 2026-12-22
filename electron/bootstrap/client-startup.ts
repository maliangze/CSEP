import { app } from 'electron'
import * as identity from '../common/client-identity.json'
import { configureClientProfile } from './client-profile'
import { isIsolatedNativeCandidate } from './native-candidate-startup'

// The credential vault reads userData while its module is loading.
if (!isIsolatedNativeCandidate) {
  configureClientProfile(app)
  if (process.platform === 'win32') app.setAppUserModelId(identity.appId)
}
