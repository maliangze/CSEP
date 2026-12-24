// Standalone Electron main process. No renderer, application profile, or script execution.
const { app, Menu, dialog } = require('electron')
const { mkdirSync, mkdtempSync, realpathSync } = require('node:fs')
const { isAbsolute, join, resolve, sep } = require('node:path')

async function run() {
  const base = process.argv[2]
  if (process.platform !== 'darwin' || !process.geteuid?.() || app.isPackaged || !base || !isAbsolute(base)) {
    throw new Error('Unsupported host.')
  }
  const output = realpathSync(base)
  const repository = realpathSync(resolve(__dirname, '..'))
  if (output === repository || output.startsWith(repository + sep)) throw new Error('Use an external directory.')
  const root = mkdtempSync(join(output, 'mac-picker-'))
  const folder = name => {
    const path = join(root, name)
    mkdirSync(path, { mode: 0o700 })
    return realpathSync(path)
  }
  app.setPath('userData', folder('electron'))
  app.setPath('sessionData', folder('session'))
  app.setPath('temp', folder('temp'))
  process.env.TMPDIR = app.getPath('temp')
  require('tsx/cjs')
  const { TaskManager } = require('../electron/runtime/task-manager.ts')
  const { MacDirectGrants } = require('../electron/runtime/conversation-script-runtime.ts')
  const { macDirectLabels, pickMacDirectDirectory } = require('../electron/bootstrap/mac-direct-picker.ts')
  const { registerMacProfile } = require('../electron/data/mac-direct-profiles.ts')
  const data = folder('profile'), resources = folder('resources'), account = join(root, 'account')
  const samples = folder('samples')
  const allowed = new Map(['A', 'B', 'C'].map(name => [folder(join('samples', name)), name]))
  await app.whenReady()
  const tasks = new TaskManager(data)
  await tasks.initialize()
  await tasks.setCurrentUser('fixture', 'acceptance')
  await registerMacProfile(data, account)
  const grants = new MacDirectGrants(tasks, data, resources, account)
  app.once('before-quit', () => tasks.clearCurrentUser())
  let busy = false
  const open = async entry => {
    if (busy) return
    busy = true
    try {
      await pickMacDirectDirectory(grants, entry, async options => {
        const result = await dialog.showOpenDialog({ ...options, defaultPath: samples,
          message: '仅限本次验收的 A、B、C 样例目录。' + options.message })
        if (!result.canceled && !allowed.has(result.filePaths[0])) throw new Error('Not a sample.')
        return result
      })
    } catch {
      process.stderr.write('未授权：仅接受本次样例目录，请核对权限和当前会话。\n')
    } finally {
      busy = false
      refresh()
    }
  }
  function refresh() {
    const entries = Object.entries(macDirectLabels).map(([entry, label]) => {
      const grant = grants.current(entry, tasks, resources)
      const state = grant ? allowed.get(grant.roots.filesRoot) : '未授权'
      return { label: `${label}：${state}`, submenu: [
        { label: '选择目录…', click: () => { void open(entry) } },
        { label: '撤销授权', enabled: !!grant, click: () => { grants.revoke(entry); refresh() } },
      ] }
    })
    Menu.setApplicationMenu(Menu.buildFromTemplate([{ label: 'CSEP', submenu: [{ role: 'quit' }] }, ...entries]))
  }
  refresh()
  app.focus({ steal: true })
}

run().catch(() => {
  process.stderr.write('无法启动：请用 Mac 普通账户和开发版 Electron，指定仓库外的绝对目录。\n')
  if (app) app.exit(1)
  else process.exitCode = 1
})
