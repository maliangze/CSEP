import type { WindowsWechatShareProgress, WindowsWechatShareStatus } from '../../src/shared/windows-wechat-share-contracts'
import { requireScope, type ScopeSource } from './scope-guard'

const busyStatus: WindowsWechatShareStatus = { status: 'busy', installed: false, certificateAvailable: false, message: '正在处理微信分享入口，请稍候。' }
export type ReportWindowsWechatShareProgress = (progress: WindowsWechatShareProgress) => void

export interface WindowsWechatShareInstallerPort {
  inspect(): Promise<WindowsWechatShareStatus>
  install(finishLocalSigning?: boolean, report?: ReportWindowsWechatShareProgress): Promise<WindowsWechatShareStatus>
  uninstall(): Promise<WindowsWechatShareStatus>
  openCertificate(): Promise<boolean>
  cancelSigning?(): Promise<WindowsWechatShareStatus>
}

/** Explicit opt-in only. Construction and status reads never install or trust anything. */
export class WindowsWechatShareService {
  private active: { progress: WindowsWechatShareProgress } | undefined

  constructor(private readonly scope: ScopeSource, private readonly installer: WindowsWechatShareInstallerPort) {}

  status(): Promise<WindowsWechatShareStatus> {
    requireScope(this.scope)
    return this.active ? Promise.resolve(this.busySnapshot(this.active.progress)) : this.installer.inspect()
  }

  async enable(finishLocalSigning?: boolean): Promise<WindowsWechatShareStatus> {
    return this.change({ phase: 'checking' }, report => this.installer.install(finishLocalSigning, report))
  }

  async disable(): Promise<WindowsWechatShareStatus> {
    return this.change({ phase: 'disabling' }, () => this.installer.uninstall())
  }

  async openCertificate(): Promise<boolean> {
    requireScope(this.scope)
    if (this.active) return false
    this.active = { progress: { phase: 'opening-certificate' } }
    try { return await this.installer.openCertificate() }
    finally { this.active = undefined }
  }

  async cancelSigning(): Promise<WindowsWechatShareStatus> {
    return this.change({ phase: 'canceling' }, () => this.installer.cancelSigning?.() ?? this.installer.inspect())
  }

  private busySnapshot(progress: WindowsWechatShareProgress): WindowsWechatShareStatus {
    return { ...busyStatus, progress }
  }

  private async change(progress: WindowsWechatShareProgress, action: (report: ReportWindowsWechatShareProgress) => Promise<WindowsWechatShareStatus>): Promise<WindowsWechatShareStatus> {
    requireScope(this.scope)
    if (this.active) return this.busySnapshot(this.active.progress)
    const active = { progress }
    this.active = active
    try { return await action(update => { if (this.active === active) active.progress = update }) }
    finally { this.active = undefined }
  }
}
