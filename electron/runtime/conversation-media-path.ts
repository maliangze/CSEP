import { localAttachment, scanAttachment, verifyLocalAttachment } from '../data/attachment-original'
import { basename, extname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { managedFilePath } from '../../pi-extension/guard'
import { attachmentAudioVideoType } from '../../src/shared/attachment-media-formats'
import type { TaskToolPolicy } from './run-types'

const unavailable = '无法读取该素材，请检查文件是否存在、权限是否允许以及路径是否包含链接。'
const outsideWorkspace = '该文件不在当前会话可访问的工作区内。可用「+」添加文件。'
const changed = '素材在读取时发生变化，请重试。'
const imageTypes = new Map([['.jpg', 'image/jpeg'], ['.jpeg', 'image/jpeg'], ['.png', 'image/png'], ['.webp', 'image/webp']])

function mentioned(prompt: string, value: string): boolean {
  if (!value || value === '.' || value === '..') return false
  const literal = value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  // Chinese instructions may be adjacent to a pasted path without whitespace.
  return new RegExp(String.raw`(?<![\p{Script=Latin}\d_.\\/:@?%+~-])${literal}(?![\p{Script=Latin}\d_.\\/:@?%+~-])`, 'u').test(prompt)
}

function comparisonText(text: string, windows: boolean): string {
  return windows ? text.replaceAll('\\', '/').replace(/(?<![\w:/])\/(?=[a-z]:\/)/gi, '').toLowerCase() : text
}

export function userMentionedMediaPath(prompt: string, candidate: string, windows = process.platform === 'win32'): boolean {
  const path = comparisonText(candidate, windows)
  const text = comparisonText(prompt, windows)
  if (mentioned(text, path)) return true
  const slash = path.lastIndexOf('/')
  return slash > 0 && mentioned(text, path.slice(0, slash)) && mentioned(text, path.slice(slash + 1))
}

function within(root: string, target: string): boolean {
  const rest = relative(root, target)
  return !isAbsolute(rest) && rest !== '..' && !rest.startsWith(`..${sep}`)
}

export function bindConversationMediaPath(prompt: string, policy: TaskToolPolicy) {
  const { applicationDataRoot } = policy
  const taskWorkspaces = applicationDataRoot && join(applicationDataRoot, 'task-workspaces', 'v1')
  const defaultWorkspace = taskWorkspaces && relative(taskWorkspaces, policy.workspaceDir) && within(taskWorkspaces, policy.workspaceDir)
  const protectedPolicy = applicationDataRoot ? { ...policy, deniedPaths: [...policy.deniedPaths, applicationDataRoot] } : policy
  return async (candidate: string, signal: AbortSignal) => {
    signal.throwIfAborted()
    if (!userMentionedMediaPath(prompt, candidate)) throw new Error('请在本轮消息中明确给出素材路径，或同时给出所在目录和完整文件名。')
    const supplied = process.platform === 'win32' ? candidate.replace(/^\/(?=[a-z]:[\\/])/i, '') : candidate
    const ext = extname(supplied).toLowerCase()
    const mediaType = attachmentAudioVideoType(ext) ?? imageTypes.get(ext)
    if (!mediaType) throw new Error('此路径不是支持的图片或音视频文件。')
    const inWorkspace = within(policy.workspaceDir, resolve(policy.workspaceDir, supplied))
    if (!inWorkspace && policy.fileAccess !== 'local') throw new Error(outsideWorkspace)
    // Preserve the current run's file access; only its bound default workspace is exempt from app data protection.
    const pathPolicy = defaultWorkspace && inWorkspace ? policy : protectedPolicy
    const checkedPath = () => managedFilePath(supplied, pathPolicy)
    const path = checkedPath()
    if (!path) throw new Error(unavailable)
    const source = await localAttachment(path).catch(() => { throw new Error(unavailable) })
    const validate = async () => {
      if (checkedPath() !== path) throw new Error(changed)
      await verifyLocalAttachment(source).catch(() => { throw new Error(changed) })
    }
    await validate()
    const { sha256 } = await scanAttachment(source, { signal }).catch(() => { signal.throwIfAborted(); throw new Error(changed) })
    await validate()
    return { readPath: path, readVersion: source.version, byteLength: source.size, sha256, mediaType, displayName: basename(path), validate }
  }
}
