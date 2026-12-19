import * as assert from 'node:assert/strict'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { evaluateToolCall, externalFileCandidate, managedFilePath } from '../../pi-extension/guard'
import { effectivePermissionPolicy } from '../domain/arrangement-plan'
import { allowsScheduledNativeScripts, conversationOriginalWriteDecision, runtimeFileToolPolicy } from './file-tool-policy'

test('interactive runs permit video-to-video without enabling it for unattended or read-only runs', () => {
  assert.ok(runtimeFileToolPolicy(undefined, '/work').allowedTools.includes('video_from_video'))
  assert.ok(!runtimeFileToolPolicy(undefined, '/work', { unattended: true }).allowedTools.includes('video_from_video'))
  const readOnly = effectivePermissionPolicy({ preset: 'read-only', approvalMode: 'confirm-each' })
  assert.ok(!runtimeFileToolPolicy(readOnly, '/work').allowedTools.includes('video_from_video'))
})

test('legacy unrestricted tasks get workspace access unless an interactive run explicitly grants local file access', () => {
  const previous = effectivePermissionPolicy({ preset: 'full-local', approvalMode: 'auto-approve' })
  assert.equal(runtimeFileToolPolicy(previous, '/work').fileAccess, 'workspace')
  assert.equal(runtimeFileToolPolicy(previous, '/work', { fullFileAccess: true, unattended: true }).fileAccess, 'workspace')
  const current = runtimeFileToolPolicy(previous, '/work', { fullFileAccess: true })
  assert.equal(current.fileAccess, 'local')
  assert.equal(current.commandPolicy, 'disabled')
  assert.equal(current.approvalMode, 'confirm-each')
  assert.ok(!current.allowedTools.includes('bash'))
})

test('scheduled native scripts require an effective workspace or explicitly authorized full-local policy', () => {
  const workspace = runtimeFileToolPolicy(effectivePermissionPolicy({ preset: 'workspace-edit' }), '/work', { unattended: true })
  const fullPermissions = effectivePermissionPolicy({ preset: 'full-local', approvalMode: 'auto-approve' })
  const fullLocal = runtimeFileToolPolicy(fullPermissions, '/work', { unattended: true, scheduledFullFileAccess: true })
  const deniedFullLocal = runtimeFileToolPolicy(fullPermissions, '/work', { unattended: true })

  assert.equal(allowsScheduledNativeScripts(workspace), true)
  assert.equal(allowsScheduledNativeScripts(fullLocal), true)
  assert.equal(fullLocal.fileAccess, 'local')
  assert.equal(allowsScheduledNativeScripts(deniedFullLocal), false)
  assert.equal(allowsScheduledNativeScripts({ ...fullLocal, scheduledFullFileAccess: undefined }), false)
  assert.equal(allowsScheduledNativeScripts(undefined), false)
  for (const denied of [
    { ...workspace, allowedPaths: ['/work/only'] },
    { ...workspace, deniedPaths: ['/work/private'] },
    { ...workspace, confirmFileWrites: true },
    { ...workspace, allowedTools: ['read'] },
    { ...workspace, unattended: false },
    { ...fullLocal, preset: 'read-only' as const },
  ]) assert.equal(allowsScheduledNativeScripts(denied), false)
})

test('confirmed scheduled image contracts grant only image generation, never read-only writes or other media mutations', () => {
  const baseline = runtimeFileToolPolicy(undefined, '/work', { unattended: true })
  const options = { unattended: true, scheduledImageGeneration: true }
  const image = runtimeFileToolPolicy(undefined, '/work', options)
  assert.deepEqual(image.allowedTools.filter(tool => !baseline.allowedTools.includes(tool)), ['media_generate_image'])
  assert.equal(image.approvalMode, 'confirm-each')
  const readOnly = runtimeFileToolPolicy(effectivePermissionPolicy({ preset: 'read-only' }), '/work', options)
  assert.ok(!readOnly.allowedTools.includes('media_generate_image'))
})

test('full access skips confirmation only for a bound original permitted by the path and tool policies', async t => {
  const base = await realpath(tmpdir())
  const root = await mkdtemp(join(base, 'csep-original-policy-'))
  t.after(async () => {
    const checkedRoot = await realpath(root)
    assert.equal(checkedRoot, root)
    assert.equal(dirname(checkedRoot), base)
    await rm(checkedRoot, { recursive: true, force: true })
  })
  const workspaceDir = join(root, 'workspace'), path = join(root, 'original.docx')
  await mkdir(workspaceDir)
  await writeFile(path, 'synthetic original')
  const local = runtimeFileToolPolicy(effectivePermissionPolicy({ preset: 'full-local' }), workspaceDir, { fullFileAccess: true })
  const bound = { ...local, originalFiles: new Map([['@original/sample', { path, identity: 'checked by the writer' }]]) }
  assert.equal(conversationOriginalWriteDecision(local, { path }), 'deny')
  assert.equal(conversationOriginalWriteDecision(bound, { path }), 'direct')
  assert.equal(conversationOriginalWriteDecision({ ...bound, deniedPaths: [path] }, { path }), 'deny')
  assert.equal(conversationOriginalWriteDecision({ ...bound, allowedTools: ['read'] }, { path }), 'deny')
  assert.equal(conversationOriginalWriteDecision({ ...bound, unattended: true }, { path }), 'deny')
})

test('application data stays private except for the active task workspace', async t => {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'csep-file-policy-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const applicationDataRoot = join(root, 'userData')
  const workspaceDir = join(applicationDataRoot, 'task-workspaces', 'v1', 'current')
  const workspaceFile = join(workspaceDir, 'report.txt')
  const appFile = join(applicationDataRoot, 'settings.txt')
  await mkdir(workspaceDir, { recursive: true })
  await writeFile(appFile, 'synthetic settings')
  await writeFile(workspaceFile, 'synthetic report')

  const options = { applicationDataRoot }
  const readOnly = runtimeFileToolPolicy(effectivePermissionPolicy({ preset: 'read-only' }), workspaceDir, options)
  const workspace = runtimeFileToolPolicy(undefined, workspaceDir, options)
  for (const policy of [readOnly, workspace]) {
    assert.equal(managedFilePath(appFile, policy), null)
    assert.equal(externalFileCandidate(appFile, policy), null)
  }
  assert.equal(evaluateToolCall('write', { path: appFile }, readOnly).allowed, false)

  const full = runtimeFileToolPolicy(effectivePermissionPolicy({ preset: 'full-local' }), workspaceDir, { ...options, fullFileAccess: true })
  assert.equal(managedFilePath(appFile, full), null)
  assert.equal(managedFilePath(appFile, full, true), null)
  assert.equal(managedFilePath(workspaceFile, full, true), workspaceFile)
  assert.equal(managedFilePath(workspaceFile, { ...full, workspaceDir: root }), null)
  assert.equal(managedFilePath(appFile, { ...full, deniedPaths: [appFile] }), null)

  const unattended = runtimeFileToolPolicy(undefined, workspaceDir, { ...options, unattended: true })
  assert.equal(managedFilePath(workspaceFile, unattended), workspaceFile)
  assert.equal(evaluateToolCall('read', { path: appFile }, unattended).allowed, false)
  assert.equal(managedFilePath(appFile, { ...workspace, workspaceDir: applicationDataRoot }), null)
  assert.equal(managedFilePath(appFile, { ...unattended, workspaceDir: applicationDataRoot }), null)
})
