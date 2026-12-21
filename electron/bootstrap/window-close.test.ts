import * as assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { test } from 'node:test'
import type { BrowserWindow } from 'electron'
import { WindowCloseController } from './window-close'
import type { WindowCloseBehavior } from '../../src/shared/window-close'

class TestWindow extends EventEmitter {
  id = 1
  webContents = Object.assign(new EventEmitter(), { isDestroyed: () => false, isCrashed: () => false })
  private readonly messageHooks = new Map<number, (wParam: Buffer) => void>()
  minimized = false
  isDestroyed() { return false }
  isMinimized() { return this.minimized }
  minimize() { this.minimized = true }
  restore() { this.minimized = false }
  hookWindowMessage(message: number, callback: (wParam: Buffer) => void) { this.messageHooks.set(message, callback) }
  systemMessage(message: number, wParam = 0) {
    const parameter = Buffer.alloc(8)
    parameter.writeUInt32LE(wParam)
    this.messageHooks.get(message)?.(parameter)
  }
  requestClose() {
    let prevented = false
    this.emit('close', { preventDefault: () => { prevented = true } })
    return prevented
  }
}

function setup(behavior: WindowCloseBehavior = 'ask', write?: (behavior: WindowCloseBehavior) => Promise<void>, platform: NodeJS.Platform = 'win32', confirmQuit?: () => boolean) {
  const window = new TestWindow()
  const requests: number[] = []
  const saved: WindowCloseBehavior[] = []
  const state = { quits: 0, installing: false }
  const browserWindow = window as unknown as BrowserWindow
  const controller = new WindowCloseController({ initialBehavior: behavior,
    settings: { write: write ?? (async value => { saved.push(value) }) },
    publish: id => requests.push(id), quit: () => { state.quits++ }, isUpdateInstallPrepared: () => state.installing,
    confirmQuit,
  })
  controller.attach(browserWindow, platform)
  window.webContents.emit('did-finish-load')
  return { controller, window, state, requests, saved, command: controller.command.bind(controller, browserWindow) }
}

test('cancelling an exit warning keeps the client open and permits a subsequent confirmed exit', async () => {
  let accepted = false, prompts = 0
  const { window, state } = setup('quit', undefined, 'win32', () => { prompts++; return accepted })
  window.requestClose()
  window.systemMessage(0x0010)
  await Promise.resolve()
  assert.equal(prompts, 1)
  assert.equal(state.quits, 0)
  accepted = true
  window.requestClose()
  await Promise.resolve()
  assert.equal(prompts, 2)
  assert.equal(state.quits, 1)
})

test('Windows system close exits a minimized window without changing its title bar preference', async () => {
  const { window, state, requests, saved, command } = setup('minimize')
  assert.equal(window.requestClose(), true, 'title bar close still follows the preference')
  assert.equal(window.isMinimized(), true)
  assert.equal(state.quits, 0)

  window.systemMessage(0x0010) // WM_CLOSE
  assert.equal(window.requestClose(), true, 'native close waits for ordered shutdown')
  window.systemMessage(0x0010)
  assert.equal(state.quits, 0, 'do not enter app.quit inside a native callback')
  await Promise.resolve()
  assert.equal(state.quits, 1)
  assert.equal(window.isMinimized(), true, 'do not restore to show a prompt')
  assert.equal(await command({ type: 'get' }), 'minimize')
  assert.deepEqual(requests, [])
  assert.deepEqual(saved, [])
})

test('only the close system command bypasses ask and invalidates a pending prompt', async () => {
  const { window, state, requests, saved, command } = setup()
  window.systemMessage(0x0112, 0xF020) // SC_MINIMIZE
  window.requestClose()
  assert.deepEqual(requests, [1])
  window.systemMessage(0x0112, 0xF063) // SC_CLOSE with reserved low bits
  window.systemMessage(0x0010) // A system command may also deliver WM_CLOSE.
  window.requestClose()
  await assert.rejects(command({ type: 'resolve', requestId: 1, action: 'minimize', remember: true }))
  assert.equal(state.quits, 1)
  assert.equal(window.isMinimized(), false)
  assert.deepEqual(requests, [1])
  assert.deepEqual(saved, [])
})

test('Windows close messages do not interfere with updater-owned shutdown', async () => {
  const { window, state, requests } = setup()
  state.installing = true
  window.systemMessage(0x0112, 0xF060)
  window.systemMessage(0x0010)
  assert.equal(window.requestClose(), false)
  await Promise.resolve()
  assert.equal(state.quits, 0)
  assert.deepEqual(requests, [])
})

test('non-Windows window close still uses the existing preference', async () => {
  const { window, state } = setup('minimize', undefined, 'darwin')
  window.systemMessage(0x0010)
  assert.equal(window.requestClose(), true)
  assert.equal(window.isMinimized(), true)
  await Promise.resolve()
  assert.equal(state.quits, 0)
})

test('close prompts once at a time; cancellation never persists or executes an action', async () => {
  const { window, requests, command, saved, state } = setup()
  assert.equal(window.requestClose(), true)
  assert.equal(window.requestClose(), true)
  assert.deepEqual(requests, [1])
  await command({ type: 'resolve', requestId: 1, action: 'cancel', remember: true })
  assert.equal(window.isMinimized(), false)
  assert.deepEqual(saved, [])
  assert.equal(state.quits, 0)
  assert.equal(window.requestClose(), true)
  assert.deepEqual(requests, [1, 2])
  await assert.rejects(command({ type: 'resolve', requestId: 1, action: 'quit', remember: false }))
})

test('minimize preserves the window and only skips later prompts when remembered', async () => {
  const { window, requests, command, saved, state } = setup()
  window.requestClose()
  await command({ type: 'resolve', requestId: 1, action: 'minimize', remember: false })
  assert.equal(window.isMinimized(), true)
  assert.equal(state.quits, 0)
  assert.deepEqual(saved, [])

  window.requestClose()
  assert.equal(window.isMinimized(), false, 'taskbar close restores the window to show the prompt')
  await command({ type: 'resolve', requestId: 2, action: 'minimize', remember: true })
  window.restore()
  window.requestClose()
  assert.equal(window.isMinimized(), true)
  assert.deepEqual(requests, [1, 2])
  assert.deepEqual(saved, ['minimize'])

  await command({ type: 'set', behavior: 'ask' })
  window.requestClose()
  assert.deepEqual(requests, [1, 2, 3])
})

test('direct exit waits for persistence and invokes the app quit path only once', async () => {
  let finish!: () => void
  const { window, requests, command, state } = setup('ask', () => new Promise(resolve => { finish = resolve }))
  window.requestClose()
  const quitting = command({ type: 'resolve', requestId: 1, action: 'quit', remember: true })
  window.requestClose()
  assert.equal(state.quits, 0)
  assert.deepEqual(requests, [1])
  finish()
  assert.equal(await quitting, 'quit')
  assert.equal(window.requestClose(), true, 'block further native closes during cleanup')
  assert.equal(state.quits, 1)
})

test('settings can select direct quit, and update shutdown never opens the close prompt', async () => {
  const { window, requests, state, command, controller } = setup()
  await command({ type: 'set', behavior: 'quit' })
  state.installing = true
  assert.equal(window.requestClose(), false)
  controller.beginShutdown()
  assert.equal(window.requestClose(), false)
  assert.equal(state.quits, 0)
  assert.deepEqual(requests, [])

  const coldStart = setup('quit')
  assert.equal(coldStart.window.requestClose(), true)
  await Promise.resolve()
  assert.equal(coldStart.state.quits, 1)
  assert.deepEqual(coldStart.requests, [])
})

test('a failed write does not quit or overwrite the effective behavior', async () => {
  const { window, requests, command, state } = setup('ask', async () => { throw Error('write denied') })
  window.requestClose()
  await assert.rejects(command({ type: 'resolve', requestId: 1, action: 'quit', remember: true }), /write denied/)
  assert.equal(await command({ type: 'get' }), 'ask')
  assert.equal(state.quits, 0)
  window.requestClose()
  assert.deepEqual(requests, [1, 2])
})
