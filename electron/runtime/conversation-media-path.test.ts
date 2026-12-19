import * as assert from 'node:assert/strict'
import { link, mkdir, mkdtemp, realpath, rm, truncate, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { attachmentImportLimits } from '../../src/shared/attachment-contracts'
import { effectivePermissionPolicy } from '../domain/arrangement-plan'
import { bindConversationMediaPath, userMentionedMediaPath } from './conversation-media-path'
import { runtimeFileToolPolicy } from './file-tool-policy'

test('matches explicit Windows paths with spaces, slash aliases and adjacent Chinese instructions', () => {
  const directory = 'C:/Users/test/deepseek harness/龙道集团办公/work'
  const input = `${directory}/sample-audible-body.mp4`
  assert.equal(userMentionedMediaPath(`/${input}给视频加片头`, input.replaceAll('/', '\\'), true), true)
  assert.equal(userMentionedMediaPath(`在「${directory}」里找 sample-audible-body.mp4`, input, true), true)
  assert.equal(userMentionedMediaPath('剪辑「素材/片段.mp4」', '素材/片段.mp4', true), true)
  assert.equal(userMentionedMediaPath(`剪辑 ${input}.zip`, input, true), false)
  assert.equal(userMentionedMediaPath(`只看目录 ${directory}`, input, true), false)
  assert.equal(userMentionedMediaPath(`处理 https://example.test/${input}`, input, true), false)
  assert.equal(userMentionedMediaPath(`处理 ${input}`, 'sample-audible-body.mp4', true), false)
  assert.equal(userMentionedMediaPath(`处理 ${input}`, `${directory}/another.mp4`, true), false)
})

test('reads only the mentioned, permitted, unlinked media file within the workspace', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'csep-media-path-')))
  t.after(() => rm(root, { recursive: true, force: true }))
  const workspace = join(root, '工作 空间')
  const privateData = join(workspace, '应用数据')
  await mkdir(privateData, { recursive: true })
  const inWorkspace = join(workspace, '正文.mp4')
  const outside = join(root, 'outside.mp4')
  const internal = join(privateData, 'internal.mp4')
  const large = join(workspace, 'large.mp4')
  const missing = join(workspace, 'missing.mp4')
  const original = join(workspace, 'original.mp4')
  const hardLink = join(workspace, 'linked.mp4')
  await Promise.all([inWorkspace, outside, internal, large, original].map(file => writeFile(file, 'test media')))
  await link(original, hardLink)
  await truncate(large, attachmentImportLimits.maxFileBytes + 1)
  const policy = runtimeFileToolPolicy(undefined, workspace, { applicationDataRoot: privateData })
  const sources = [inWorkspace, outside, internal, large, missing, hardLink]
  const read = bindConversationMediaPath(sources.map(path => `「${path}」`).join('\n'), policy)
  const signal = new AbortController().signal
  const source = await read(inWorkspace, signal)
  assert.equal(source.readPath, inWorkspace)
  assert.equal(source.mediaType, 'video/mp4')
  assert.equal('bytes' in source, false)
  await assert.rejects(read(outside, signal), /不在当前会话可访问的工作区内/)
  for (const path of [internal, hardLink, missing]) await assert.rejects(read(path, signal), /无法读取该素材/)
  assert.equal((await read(large, signal)).byteLength, attachmentImportLimits.maxFileBytes + 1)
  await writeFile(inWorkspace, 'new source')
  await assert.rejects(source.validate(), /变化/)
  await assert.rejects(read(original, signal), /明确给出素材路径/)
  await assert.rejects(read(inWorkspace, AbortSignal.abort()), { name: 'AbortError' })
  const denied = bindConversationMediaPath(inWorkspace, { ...policy, deniedPaths: [inWorkspace] })
  await assert.rejects(denied(inWorkspace, signal), /无法读取该素材/)
})

test('imports the specified external file only with effective full access for this run', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'csep-media-path-')))
  t.after(() => rm(root, { recursive: true, force: true }))
  const appData = join(root, 'app-data')
  const ownerWorkspaces = join(appData, 'task-workspaces', 'v1', 'org', 'member')
  const workspace = join(ownerWorkspaces, 'this-task')
  const otherWorkspace = join(ownerWorkspaces, 'other-task')
  const desktop = join(root, '用户 桌面')
  await Promise.all([workspace, otherWorkspace, desktop].map(path => mkdir(path, { recursive: true })))
  const input = join(desktop, '正文.mp4')
  const sibling = join(desktop, '未提到.mp4')
  const otherTask = join(otherWorkspace, 'private.mp4')
  const local = join(workspace, '本轮.mp4')
  await Promise.all([input, sibling, otherTask, local].map(path => writeFile(path, 'original')))
  const prompt = [input, otherTask, local].map(path => `「${path}」`).join('\n')
  const saved = effectivePermissionPolicy({ preset: 'full-local', approvalMode: 'auto-approve' })
  const signal = new AbortController().signal
  for (const policy of [
    runtimeFileToolPolicy(undefined, workspace, { applicationDataRoot: appData, fullFileAccess: true }),
    runtimeFileToolPolicy(saved, workspace, { applicationDataRoot: appData }),
    runtimeFileToolPolicy(saved, workspace, { applicationDataRoot: appData, fullFileAccess: true, unattended: true }),
  ]) {
    const read = bindConversationMediaPath(prompt, policy)
    assert.equal((await read(local, signal)).displayName, '本轮.mp4')
    await assert.rejects(read(input, signal), /不在当前会话可访问的工作区内/)
  }
  const policy = runtimeFileToolPolicy(saved, workspace, { applicationDataRoot: appData, fullFileAccess: true })
  const read = bindConversationMediaPath(prompt, policy)
  assert.equal((await read(input, signal)).readPath, input)
  assert.equal((await read(local, signal)).displayName, '本轮.mp4')
  await assert.rejects(read(sibling, signal), /明确给出素材路径/)
  await assert.rejects(read(otherTask, signal), /无法读取该素材/)
})
