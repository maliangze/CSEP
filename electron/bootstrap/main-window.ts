/**
 * electron/bootstrap/main-window.ts — 主窗口的创建与显示
 *
 * 只管窗口本身：尺寸、preload 注入、加载渲染进程、可见性兜底。
 * 不认识任何业务对象，也不持有窗口引用——引用归 renderer-bridge。
 */
import { app, BrowserWindow, dialog, Menu, shell } from 'electron'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { installSpeechPermissions, type SpeechPermissionGate } from './speech-permissions'
import { logger } from '../common/logger'
import { externalWebLink } from '../common/external-web-link'
import { createRendererDocument, type RendererDocument } from '../common/renderer-document'
import { getWindowChromeConfig } from '../common/window-layout'
import appIcon from '../../build/icon.png?asset'

export const mainWindowIconPath = appIcon

const log = logger.child('main-window')

export interface MainWindowOptions {
  rendererDocument?: RendererDocument
  speech?: SpeechPermissionGate
  showOnReady?: boolean
  /** 窗口关闭时通知调用方断开推送。 */
  onClosed: () => void
  onRestored?: () => void
}

export function mainRendererDocument(packaged: boolean): RendererDocument {
  return createRendererDocument(pathToFileURL(join(__dirname, '../renderer/index.html')).href,
    packaged ? undefined : process.env['ELECTRON_RENDERER_URL'])
}

export function createMainWindow({ onClosed, onRestored, speech, showOnReady = true, rendererDocument = mainRendererDocument(true) }: MainWindowOptions): BrowserWindow {
  Menu.setApplicationMenu(null)

  const windowChrome = getWindowChromeConfig(process.platform)
  const window = new BrowserWindow({
    width: 1200,
    height: 800,
    minWidth: 960,
    minHeight: 640,
    center: true,
    show: false,
    title: '元机AI',
    icon: appIcon,
    backgroundColor: '#f7f8fc',
    autoHideMenuBar: true,
    titleBarStyle: windowChrome.titleBarStyle,
    ...(windowChrome.trafficLightPosition ? { trafficLightPosition: windowChrome.trafficLightPosition } : {}),
    ...(windowChrome.titleBarOverlay ? { titleBarOverlay: windowChrome.titleBarOverlay } : {}),
    webPreferences: {
      preload: join(__dirname, '../preload/index.mjs'),
      contextIsolation: true,
      nodeIntegration: false,
      nodeIntegrationInSubFrames: false,
      webviewTag: false,
      sandbox: false, // The shell uses the bundled ESM preload; remote browser tabs have no preload.
    },
  })

  // 回答中的网页链接交给系统浏览器，禁止创建继承 preload 的子窗口。
  window.webContents.setWindowOpenHandler(({ url }) => {
    const link = rendererDocument.allows(window.webContents.getURL()) ? externalWebLink(url) : null
    if (link) {
      void shell.openExternal(link).catch(error => {
        log.warn('could not open external webpage', { error })
      })
    }
    return { action: 'deny' }
  })
  window.webContents.on('will-attach-webview', event => event.preventDefault())

  const rendererUrl = rendererDocument.url
  installSpeechPermissions(window, rendererUrl, speech)

  let generation = 0
  let failed = false
  let presenting = false
  let loaded = false
  let quitting = false
  const onQuit = () => { quitting = true }
  app.on('before-quit', onQuit)
  const available = () => !quitting && !window.isDestroyed() && !window.webContents.isDestroyed()
  const offerReload = async (): Promise<void> => {
    if (presenting || !failed || !available() || !window.isVisible() || window.isMinimized()) return
    presenting = true
    const attempt = generation
    try {
      const choice = await dialog.showMessageBox(window, {
        type: 'warning', message: '页面无法显示',
        detail: '后台工作可能仍在继续。重新加载会丢弃未保存的输入，请先查看工作记录再决定是否重新执行任务。',
        buttons: ['暂不重载', '重新加载'], defaultId: 0, cancelId: 0, noLink: true,
      })
      if (attempt !== generation || !available() || !failed) return
      if (choice.response === 1) {
        failed = false
        void load()
      }
    } catch { log.error('renderer recovery dialog unavailable') }
    finally { presenting = false }
  }
  const failure = (reason: string, code?: number) => {
    if (!available() || failed) return
    failed = true
    log.error('renderer unavailable', { page: 'main', version: app.getVersion(), reason, code })
    if (!loaded && showOnReady && !window.isVisible()) window.show()
    void offerReload()
  }
  const load = async (): Promise<void> => {
    const attempt = ++generation
    try {
      await window.loadURL(rendererUrl)
    } catch (error) {
      if (attempt !== generation || (error && typeof error === 'object' && 'code' in error && error.code === 'ERR_ABORTED')) return
      failure('load-rejected')
    }
  }
  window.on('show', () => { void offerReload() })
  window.on('restore', () => { void offerReload() })
  window.on('show', () => onRestored?.())
  window.on('restore', () => onRestored?.())
  window.on('resize', () => onRestored?.())
  window.webContents.on('did-fail-load', (_event, errorCode, _description, _url, mainFrame) => {
    if (mainFrame && errorCode !== -3) failure('load-failed', errorCode)
  })
  window.webContents.on('render-process-gone', (_event, details) => {
    if (details.reason !== 'clean-exit') failure(details.reason, details.exitCode)
  })

  window.webContents.on('did-finish-load', () => {
    generation++
    failed = false
    loaded = true
    log.info('renderer loaded')
    // 某些 Windows/Electron 组合在从 Vite 开发服务器加载渲染进程时，
    // 不会触发 ready-to-show。加载成功后不要让窗口一直隐藏。
    if (showOnReady && !window.isDestroyed() && !window.isVisible()) window.show()
  })

  window.once('ready-to-show', () => {
    if (showOnReady && !window.isDestroyed()) window.show()
  })

  window.on('closed', onClosed)
  window.once('closed', () => app.removeListener('before-quit', onQuit))
  void load()

  log.info('main window created')
  return window
}


