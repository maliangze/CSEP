/**
 * electron/main.ts — Electron 主进程入口
 *
 * 只做四件事，一个业务判断都没有：
 *   兼容层 → 组装后端 → 注册路由表 → 窗口与生命周期
 *
 * 没有模块级可变状态：后端由 bootstrap/build-backend.ts 装配，窗口引用归
 * bootstrap/renderer-bridge.ts，IPC 注册归 controller/router.ts。
 */
import './common/undici-polyfill'; // Pi SDK 使用的网络兼容层，必须是第一个副作用 import。
import { isIsolatedNativeCandidate } from './bootstrap/native-candidate-startup';
import './bootstrap/client-startup';
import * as identity from './common/client-identity.json';
import { app, dialog, nativeImage, Notification, powerMonitor, safeStorage } from 'electron';
import { createBackend } from './bootstrap/build-backend';
import { createAppUpdater } from './bootstrap/create-app-updater';
import { createMainWindow, mainRendererDocument, mainWindowIconPath } from './bootstrap/main-window';
import {
  prepareDesktopNotificationIcon,
  shouldShowDesktopNotification,
  TaskDesktopNotifier,
} from './bootstrap/task-desktop-notifier';
import { createSkillImport } from './bootstrap/create-skill-import';
import { installSkillImportDeepLinks } from './bootstrap/skill-import-deep-link';
import { resolveSkillImportInstances } from './common/runtime-config';
import { loadGatewayProtocolConfig } from './common/gateway-protocol-config';
import type { SkillImportService } from './service/skill-import-service';
import { registerResultFileScheme, installResultFileProtocol } from './bootstrap/result-file-protocol';
import { RendererBridge } from './bootstrap/renderer-bridge';
import { BrowserWorkspace } from './bootstrap/browser-workspace';
import { installShutdownHandler } from './bootstrap/shutdown';
import { WindowCloseController } from './bootstrap/window-close';
import { WindowCloseSettings } from './data/window-close-settings';
import type { SpeechPermissionGate } from './bootstrap/speech-permissions';
import { logger } from './common/logger';
import { join } from 'node:path';
import { installFileLogging } from './common/file-log';
import { recordWechatShare, wechatShareLogScope } from './common/wechat-share-log';
import { createRequestContext } from './controller/request-context';
import { registerRoutes } from './controller/router';
import { cleanExpiredMacWechatShares, discardMacWechatShare, receiveMacWechatShare } from './runtime/mac-wechat-share';
import { receiveWindowsWechatShare } from './runtime/windows-wechat-share';
import { listeners, routes } from './controller/routes';
import {
  installProcessHandlers,
  reportFatal,
  setFatalPresenter,
} from './errors/error-reporter';

const log = logger.child('main');
registerResultFileScheme();

/** main -> renderer 的唯一出口，同时持有当前窗口。 */
const bridge = new RendererBridge();
function focusMainWindow(): void {
  const window = bridge.currentWindow();
  if (window?.isMinimized()) window.restore();
  window?.show();
  window?.focus();
}
const deepLinks = installSkillImportDeepLinks(app, {
  acceptLinks: !isIsolatedNativeCandidate,
  argv: process.argv,
  trustedInstances: new Set(resolveSkillImportInstances(process.env['SEP_SKILL_IMPORT_INSTANCES']).map(instance => instance.instanceId)),
  focus: focusMainWindow,
  windowsShare: process.platform === 'win32',
  macShare: process.platform === 'darwin' && app.isPackaged,
});

/**
 * 致命错误只弹第一次。`uncaughtException` 可能来自定时器或事件监听器而反复触发，
 * `dialog.showErrorBox` 是模态的，弹第二次起只会让应用彻底没法操作。
 * 后续异常仍然由 error-reporter 记进日志，不丢。
 */
let fatalPresented = false;

function presentFatalOnce(error: unknown): void {
  if (fatalPresented) return;
  fatalPresented = true;
  reportFatal('应用遇到未预期的错误', error, { stage: 'uncaught-exception' });
}

if (deepLinks.primary) app.whenReady().then(async () => {
  const logs = join(app.getPath('userData'), 'logs');
  const stopFileLogging = installFileLogging(logs);
  app.once('will-quit', stopFileLogging);
  if (process.platform === 'win32') {
    app.once('will-quit', installFileLogging(logs, 64 * 1024, { name: 'wechat-share.jsonl', accepts: record => record.scope === wechatShareLogScope }));
  }
  // 报错模块的两件兜底：进程级异常有痕迹，致命错误用户看得见（第 4.3 节）。
  setFatalPresenter((title, message) => dialog.showErrorBox(title, message));
  installProcessHandlers({ onFatal: presentFatalOnce });
  log.info('application ready', { version: app.getVersion(), platform: process.platform });

  // 组装必须先成功再开窗。失败就弹中文错误框并退出——留一个"能打开但坏掉"的窗口
  // 比直接退出更糟：用户会以为应用还能用（第 4.3 节、C3）。
  try {
    await loadGatewayProtocolConfig(app.getPath('userData'));
    const rendererDocument = mainRendererDocument(app.isPackaged);
    if (app.isPackaged && !isIsolatedNativeCandidate) app.setAsDefaultProtocolClient(identity.skillImportProtocol);
    let importVisible = false;
    const skillImport = await createSkillImport({ userDataDir: app.getPath('userData'), clientVersion: app.getVersion(),
      publish: state => {
        bridge.skillImportStateChanged(state);
        if (state.visible && !importVisible) focusMainWindow();
        importVisible = state.visible;
      } });
    let taskDesktopNotifier: TaskDesktopNotifier | null = null;
    const browserWorkspace = new BrowserWorkspace(
      () => bridge.currentWindow(),
      taskId => bridge.browserWorkspaceChanged(taskId),
      undefined,
      (taskId, active, site) => taskDesktopNotifier?.browserLoginChanged(taskId, active, site),
    );
    const backend = await createBackend({
      browserWorkspace,
      userDataDir: app.getPath('userData'),
      renderer: bridge,
      isEncryptionAvailable: () => safeStorage.isEncryptionAvailable(),
      skillImport,
    });

    const updater = createAppUpdater(backend, bridge, { disabled: isIsolatedNativeCandidate });
    const closeSettings = new WindowCloseSettings(app.getPath('userData'));
    const windowClose = new WindowCloseController({
      settings: closeSettings,
      initialBehavior: await closeSettings.read(),
      publish: requestId => bridge.windowCloseRequested(requestId),
      quit: () => app.quit(),
      confirmQuit: window => !backend.peekTaskRuntime()?.hasActiveScriptJobs() || dialog.showMessageBoxSync(window, {
        type: 'warning', message: '仍有后台脚本任务。退出将中断这些任务，不会撤销已经提交的外部请求。',
        buttons: ['继续运行', '退出客户端'], defaultId: 0, cancelId: 0, noLink: true,
      }) === 1,
      isUpdateInstallPrepared: () => updater.isInstallPrepared(),
    });
    function openMainWindow(speech: SpeechPermissionGate, skillImport: SkillImportService, showOnReady = true): void {
      const window = createMainWindow({ speech, showOnReady, rendererDocument, onClosed: () => {
        bridge.attach(null);
        browserWorkspace.clear();
        backend.attachments.wechatShares.clear();
        void skillImport.cancelActive();
      }, onRestored: () => browserWorkspace.refresh() });
      bridge.attach(window, rendererDocument);
      windowClose.attach(window);
    }
    const notificationIconPath = prepareDesktopNotificationIcon({
      sourcePath: mainWindowIconPath,
      userDataDir: app.getPath('userData'),
      renderPng: (sourcePath, size) => {
        const image = nativeImage.createFromPath(sourcePath);
        return image.isEmpty() ? null : image.resize({ width: size, height: size, quality: 'best' }).toPNG();
      },
    });
    taskDesktopNotifier = new TaskDesktopNotifier({
      isSupported: () => Notification.isSupported(),
      shouldNotify: () => shouldShowDesktopNotification(bridge.currentWindow()),
      createNotification: payload => new Notification({
        title: payload.title,
        body: payload.body,
        ...(payload.icon ? { icon: payload.icon } : {}),
      }),
      icon: notificationIconPath,
      onOpenTask: taskId => {
        const existed = Boolean(bridge.currentWindow());
        if (!existed) openMainWindow(backend.speech, skillImport);
        focusMainWindow();
        const window = bridge.currentWindow();
        if (!existed && window && !window.isDestroyed()) {
          window.webContents.once('did-finish-load', () => bridge.openTaskNotification(taskId));
        } else {
          bridge.openTaskNotification(taskId);
        }
      },
      onFocusWindow: () => {
        if (!bridge.currentWindow()) openMainWindow(backend.speech, skillImport);
        focusMainWindow();
      },
    });
    bridge.setTaskObserver(taskDesktopNotifier);
    const uninstallResultFiles = installResultFileProtocol(backend.resultFiles);
    app.once('will-quit', uninstallResultFiles);
    registerRoutes({ ...createRequestContext(backend, () => bridge.currentWindow(), updater), rendererDocument, windowClose }, { routes, listeners });
    const onSystemResume = () => {
      backend.wakeScheduledTasks();
    };
    powerMonitor.on('resume', onSystemResume);
    app.once('before-quit', () => {
      bridge.setTaskObserver(null);
      taskDesktopNotifier?.dispose();
      taskDesktopNotifier = null;
      windowClose.beginShutdown();
      powerMonitor.removeListener('resume', onSystemResume);
      updater.dispose();
    });
    installShutdownHandler({
      stop: () => backend.stopForApp(),
      isUpdateInstallPrepared: () => updater.isInstallPrepared(),
      describeState: () => ({ runtimeLoaded: backend.peekTaskRuntime() !== null }),
    });
    if (deepLinks.hasPendingLinks()) openMainWindow(backend.speech, skillImport, false);
    else openMainWindow(backend.speech, skillImport);
    function showWechatShare(): void {
      if (!bridge.currentWindow()) openMainWindow(backend.speech, skillImport);
      focusMainWindow();
      bridge.wechatShareAvailable();
    }
    deepLinks.attachWindowsShare((id, cold) => {
      void backend.attachments.wechatShares.receive(cold, consume => receiveWindowsWechatShare(id, consume)).then(accepted => {
        if (accepted) {
          showWechatShare();
          recordWechatShare('share_available_triggered');
        }
      });
    });
    if (process.platform === 'darwin' && app.isPackaged && !isIsolatedNativeCandidate) {
      const inbox = join(app.getPath('userData'), 'WechatShare', 'Inbox');
      void cleanExpiredMacWechatShares(inbox);
      deepLinks.attachMacShare((id, cold) => {
        void backend.attachments.wechatShares.receive(cold, consume => receiveMacWechatShare(id, inbox, consume)).then(async accepted => {
          if (accepted) showWechatShare();
          else await discardMacWechatShare(id, inbox);
        });
      });
    }
    deepLinks.attach(async link => {
      if (!bridge.currentWindow()) openMainWindow(backend.speech, skillImport, false);
      await skillImport.open(link);
      const state = await skillImport.getState();
      if (state.visible && state.phase === 'awaiting-local-consent' && state.sessionId === link.sessionId && state.instanceId === link.instanceId) focusMainWindow();
    });
    app.once('will-quit', () => deepLinks.dispose());
    app.on('activate', () => {
      if (!bridge.currentWindow()) openMainWindow(backend.speech, skillImport);
      else focusMainWindow();
    });
    updater.startAutomaticCheck();
  } catch (error) {
    reportFatal('无法启动任务运行时', error, { stage: 'compose-backend' });
    app.exit(1);
    return;
  }

  // 任务运行时延迟到首次任务执行时初始化（SDK 加载边界，见 AGENTS.md）。
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});


