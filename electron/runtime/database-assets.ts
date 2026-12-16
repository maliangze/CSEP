import * as release from '../../resources/database-mcp-release.json'
import { ConnectorAssetStore } from '../data/connector-asset-store'
import { ConnectorDependencies } from './connector-dependencies'

export function createDatabaseAssets(userDataDir: string, request: typeof fetch, platform = process.platform, arch = process.arch) {
  if (platform !== 'win32' && platform !== 'darwin' && platform !== 'linux') return
  if (arch !== 'x64' && arch !== 'arm64') return
  const [archive, bytes, sha256] = release.targets[`${platform}-${arch}`]
  if (typeof archive !== 'string' || typeof bytes !== 'number' || typeof sha256 !== 'string') throw new Error('Invalid database release metadata')
  const binary = platform === 'win32' ? 'db-mcp-server.exe' : 'db-mcp-server'
  const store = new ConnectorAssetStore(userDataDir, {
    id: 'database', version: release.version, platform, arch, archive, binary, bytes, sha256,
    files: [{ name: binary, bytes, sha256 }],
  }, false, true)
  return { binary: store.path(binary), dependency: new ConnectorDependencies(store, request, release.origin, 'follow') }
}
