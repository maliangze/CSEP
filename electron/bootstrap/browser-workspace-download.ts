import { randomUUID } from 'node:crypto'
import { readFile, stat, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { app, type DownloadItem, type WebContents } from 'electron'
import { BrowserWorkspaceNavigationFailed } from '../domain/browser-workspace'

const maxBytes = 32 * 1024 * 1024
const failure = (message: string) => new BrowserWorkspaceNavigationFailed(message)
const pending = new WeakMap<WebContents, {
  origin: string
  check(): void
  accept(item: DownloadItem, closePopup?: () => void): void
  reject(error: unknown): void
}>()

export function handleWorkspaceDownload(event: Electron.Event, item: DownloadItem, owner: WebContents,
  source: string, closePopup?: () => void): boolean {
  const request = pending.get(owner)
  if (!request) return false
  pending.delete(owner)
  try {
    request.check()
    if (new URL(source).origin !== request.origin || item.getURLChain().some(url =>
      new URL(url.replace(/^blob:/, '')).origin !== request.origin)) {
      throw failure('成果下载仅支持当前站点，文件未保存。')
    }
    if (/^(?:text\/html|application\/xhtml\+xml)/i.test(item.getMimeType())) throw failure('收到网页，未保存为文件。')
    if (item.getTotalBytes() > maxBytes) throw failure('文件超过 32 MiB。')
    request.accept(item, closePopup)
  } catch (error) {
    event.preventDefault()
    closePopup?.()
    request.reject(error)
  }
  return true
}

export async function captureButtonDownload(contents: WebContents, signal: AbortSignal, dispatch: () => Promise<void>,
  check: () => void): Promise<Uint8Array> {
  signal.throwIfAborted()
  if (pending.has(contents)) throw failure('已有下载正在等待。')
  const file = join(app.getPath('temp'), 'csep-browser-' + randomUUID() + '.download')
  let active: DownloadItem | undefined
  const controller = new AbortController()
  const cancelled = AbortSignal.any([signal, controller.signal])
  const timeout = setTimeout(() => controller.abort(), 15_000)
  const destroyed = () => controller.abort()
  contents.once('destroyed', destroyed)
  try {
    const download = new Promise<Uint8Array>((resolve, reject) => {
      pending.set(contents, {
        origin: new URL(contents.getURL()).origin, check, reject,
        accept(item, closePopup) {
          clearTimeout(timeout)
          item.setSavePath(file)
          active = item
          item.on('updated', () => {
            if (item.getReceivedBytes() > maxBytes) {
              reject(failure('文件超过 32 MiB。'))
              active = undefined
              item.cancel()
            }
          })
          item.once('done', (_event, status) => {
            active = undefined
            closePopup?.()
            void (async () => {
              if (status !== 'completed') throw failure('下载未完成。')
              check()
              const { size } = await stat(file)
              if (!size || size > maxBytes) throw failure('下载文件为空或超过 32 MiB。')
              const bytes = await readFile(file, { signal })
              if (bytes.length !== size || /^\s*(?:<!doctype html|<html\b)/i.test(bytes.subarray(0, 512).toString())) {
                throw failure('未取得可保存的文件。')
              }
              return bytes
            })().finally(() => unlink(file).catch(() => undefined)).then(resolve, reject)
          })
        },
      })
      cancelled.addEventListener('abort', () => reject(failure('未确认下载完成，请核对下载记录，勿重复提交。')), { once: true })
    })
    const [bytes] = await Promise.all([download, dispatch()])
    return bytes
  } finally {
    clearTimeout(timeout)
    contents.off('destroyed', destroyed)
    pending.delete(contents)
    active?.cancel()
    controller.abort()
  }
}
