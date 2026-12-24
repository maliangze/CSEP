import type { App } from 'electron'
import { win32 } from 'node:path'
import * as identity from '../common/client-identity.json'

type WindowsShareProtocolApp = Pick<App, 'isDefaultProtocolClient' | 'setAsDefaultProtocolClient' | 'removeAsDefaultProtocolClient'>

export function isStableWindowsShareCommand(command: string, installDirectory: string): boolean {
  if (!win32.isAbsolute(installDirectory)) return false
  const match = /^"([^"\r\n]+)"(?: (?:"--user-data-dir=[^"\r\n]+"|--user-data-dir=[^"\s]+))? "%1"$/u.exec(command)
  return match?.[0] === command && match[1].toLowerCase() === win32.join(installDirectory, identity.windowsExecutable).toLowerCase()
}

/** Use the same explicit user-data-directory switch as the running client, when present. */
export function createWindowsShareProtocolClient(application: WindowsShareProtocolApp, executable: string, args: string[] = []): WindowsShareProtocolApp {
  return {
    isDefaultProtocolClient: protocol => application.isDefaultProtocolClient(protocol, executable, args),
    setAsDefaultProtocolClient: protocol => application.setAsDefaultProtocolClient(protocol, executable, args),
    removeAsDefaultProtocolClient: protocol => application.removeAsDefaultProtocolClient(protocol, executable, args),
  }
}
