import * as assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { lstat, mkdtemp, mkdir, realpath, rename, rm, symlink, truncate, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { DocumentPreviewStore } from './document-preview-store'
import { listArrangementOutputFiles } from './arrangement-output-files'
import { ConversationArtifactStore } from './conversation-artifact-store'
import { ResultFileStore } from './result-file-store'
import { WorkPlanStore } from './work-plan-store'
import { ArrangementCheckpointStore, type ArrangementCheckpoint } from './arrangement-checkpoint-store'
import type { WorkPlan } from '../domain/arrangement-plan'
import type { TaskReadView } from '../../src/shared/types'
import type { ScheduledOccurrence } from '../../src/shared/scheduled-tasks'
import { ScopePath } from './scope-path'

test('preview joins owner-local planned deliveries with node completion, independent of the parent task status', async t => {
  const root = await mkdtemp(join(tmpdir(), 'sep-preview-plan-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const owner = { memberId: 'member', enterpriseId: 'enterprise' }
  const plans = new WorkPlanStore(root), checkpoints = new ArrangementCheckpointStore(root)
  const store = new DocumentPreviewStore(root, plans, checkpoints)
  const plan: WorkPlan = { id: 'task', schemaVersion: 1, sourceDraftId: 'draft', sourceDraftRevision: 1,
    owner, mode: 'auto', title: 'Report', goal: 'Report', conversation: null,
    nodes: [{ id: 'node', subscriptionId: 'sub', modelId: 'model', title: 'Report', instruction: 'Write', expectedOutput: 'Report',
      dependsOn: [], skillIds: [], requiresUserConfirmation: false,
      deliverables: [{ id: 'report', name: 'Report', path: 'report.md', format: 'md', contentOutline: ['Report'], acceptanceCriteria: ['Report'] }] }],
    workspace: { mode: 'shared', path: root }, permissions: { preset: 'workspace-edit', allowedTools: [], allowedPaths: [], deniedPaths: [], requireApprovalFor: [], commandPolicy: 'disabled' },
    confirmedInputs: [], planHash: 'hash', createdAt: 1 }
  const checkpoint: ArrangementCheckpoint = { version: 1, taskId: 'task', owner, planHash: 'hash', activeRunId: 'run', updatedAt: 1,
    state: { status: 'running', failureNodeIds: [], interruptionReason: null,
      nodes: [{ nodeId: 'node', status: 'completed', attempt: 1, error: null, output: null,
        delivery: { validationAttempts: 1, issues: [], finalFiles: [{ id: 'report', path: 'report.md', format: 'md', size: 5, sha256: 'a'.repeat(64), nodeRunId: 'node-run', validatedAt: 1 }] } },
      { nodeId: 'peer', status: 'running', attempt: 1, error: null, output: null }] } }
  await plans.save(owner, plan); await checkpoints.save(owner, checkpoint)
  await writeFile(join(root, 'report.md'), 'hello')
  assert.equal((await store.getDelivery(owner, 'task', 'node', 'report'))?.status, 'completed')
  assert.equal(await store.getDeliveryPath(owner, 'task', 'node', 'report'), await realpath(join(root, 'report.md')))
  assert.equal(await store.getDeliveryPath({ ...owner, memberId: 'other' }, 'task', 'node', 'report'), null)
  const node = checkpoint.state.nodes[0]
  const file = node.delivery!.finalFiles[0]
  await checkpoints.save(owner, { ...checkpoint, state: { ...checkpoint.state, nodes: [
    { ...node, delivery: { ...node.delivery!, finalFiles: [{ ...file, sourceArtifact: { kind: 'image', artifactId: 'asset', sha256: file.sha256 } }] } },
  ] } })
  assert.equal(await store.getDeliveryPath(owner, 'task', 'node', 'report'), await realpath(join(root, 'report.md')))
  await checkpoints.save(owner, checkpoint)
  assert.equal(await store.getDelivery({ ...owner, memberId: 'other' }, 'task', 'node', 'report'), null)
  assert.equal(await store.getDelivery(owner, 'task', 'peer', 'report'), null)
  assert.equal(await store.getDelivery(owner, 'task', 'node', 'forged'), null)
  await checkpoints.save(owner, { ...checkpoint, planHash: 'different-plan' })
  assert.equal(await store.getDelivery(owner, 'task', 'node', 'report'), null)
})

test('scheduled delivery preview and save intents use the verified actual filename for ordinary files', async t => {
  const root = await mkdtemp(join(tmpdir(), 'sep-preview-scheduled-name-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const owner = { memberId: 'member', enterpriseId: 'enterprise' }
  const plans = new WorkPlanStore(root), checkpoints = new ArrangementCheckpointStore(root)
  const store = new DocumentPreviewStore(root, plans, checkpoints)
  const plan: WorkPlan = { id: 'task', schemaVersion: 1, sourceDraftId: 'draft', sourceDraftRevision: 1,
    owner, mode: 'auto', title: '日报', goal: '日报', conversation: null,
    scheduledOrigin: { definitionId: 'definition', occurrenceId: 'occurrence' },
    nodes: [{ id: 'node', subscriptionId: 'sub', modelId: 'model', title: '日报', instruction: 'Write', expectedOutput: 'Report',
      dependsOn: [], skillIds: [], requiresUserConfirmation: false,
      deliverables: [{ id: 'report', name: 'Report', path: 'reports/report-dd-HH-mm.md', format: 'md', contentOutline: ['Report'], acceptanceCriteria: ['Report'] }] }],
    workspace: { mode: 'shared', path: root }, permissions: { preset: 'workspace-edit', allowedTools: [], allowedPaths: [], deniedPaths: [], requireApprovalFor: [], commandPolicy: 'disabled' },
    confirmedInputs: [], planHash: 'occurrence:1', createdAt: 1 }
  const actual = 'reports/report-26-11-26.md'
  const sha256 = createHash('sha256').update('hello').digest('hex')
  const file = { id: 'report', path: actual, format: 'md', size: 5, sha256, nodeRunId: 'node-run', validatedAt: 1,
    saveIntent: { startedAt: 1, when: 1, title: '日报', name: 'report-26-11-26.md', version: `node-run:${sha256}:${actual}` } }
  const checkpoint: ArrangementCheckpoint = { version: 1, taskId: 'task', owner, planHash: plan.planHash, activeRunId: 'run', updatedAt: 1,
    state: { status: 'completed', failureNodeIds: [], interruptionReason: null,
      nodes: [{ nodeId: 'node', status: 'completed', attempt: 1, error: null, output: null,
        delivery: { validationAttempts: 1, issues: [], finalFiles: [file] } }] } }
  await plans.save(owner, plan); await checkpoints.save(owner, checkpoint)
  await mkdir(join(root, 'reports'))
  await writeFile(join(root, actual), 'hello')
  assert.equal((await store.getDelivery(owner, 'task', 'node', 'report'))?.file.path, actual)
  assert.equal(await store.getDeliveryPath(owner, 'task', 'node', 'report'), await realpath(join(root, actual)))
  assert.equal((await store.read(owner, 'task', file, root)).bytes.toString(), 'hello')
  assert.deepEqual(await store.deliverySaveIntents(owner, 'task'), [{ nodeId: 'node', deliverableId: 'report', intent: file.saveIntent }])
  const run: ScheduledOccurrence = { id: 'occurrence', definitionId: 'definition', revision: 1, taskId: 'task',
    input: { mode: 'general', modelId: 'model', name: '日报', goal: 'Report', scheduledAt: 1, timezone: 'Asia/Shanghai', workDir: root,
      permissions: { preset: 'workspace-edit', approvalMode: 'auto-approve' } },
    plan: { status: 'ready', objective: 'Report', instruction: 'Write', expectedOutput: 'Report', deliverables: [] },
    status: 'completed', scheduledAt: 1, firstEligibleAt: 1, startDeadline: 2, startedAt: 1, finishedAt: 2,
    nextRetryAt: null, error: null, attempts: [], stopReason: null }
  const [registered] = await store.scheduledDeliveries(owner, run)
  assert.ok(registered)
  const { signal } = new AbortController()
  const original = await realpath(join(root, actual))
  const paths = (allow = true) => store.scheduledFollowupPaths(owner, run, path => allow && path === original, signal)
  assert.deepEqual(await paths(), [original])
  assert.deepEqual(await paths(false), [])
  await assert.rejects(store.scheduledFollowupPaths(owner, run, () => true, AbortSignal.abort()), { name: 'AbortError' })
  assert.equal((await store.readScheduledDelivery(owner, run.taskId, registered, signal, 32)).bytes.toString(), 'hello')
  await assert.rejects(store.readScheduledDelivery(owner, run.taskId, registered, signal, 4), /FILE_TOO_LARGE/)
  for (const foreign of [{ ...owner, memberId: 'other' }, { ...owner, enterpriseId: 'other' }]) {
    assert.deepEqual(await store.scheduledDeliveries(foreign, run), [])
  }
  for (const mismatch of [{ id: 'other' }, { revision: 2 }, { definitionId: 'other' }, { status: 'running' as const }]) {
    assert.deepEqual(await store.scheduledDeliveries(owner, { ...run, ...mismatch }), [])
  }
  await checkpoints.save(owner, { ...checkpoint, state: { ...checkpoint.state, status: 'running' } })
  assert.deepEqual(await store.scheduledDeliveries(owner, run), [])
  await checkpoints.save(owner, checkpoint)
  await writeFile(join(root, actual), 'other')
  assert.deepEqual(await paths(), [])
  const edits = { [original]: createHash('sha256').update('other').digest('hex') }
  assert.deepEqual(await store.scheduledFollowupPaths(owner, run, () => true, signal, edits), [original])
  assert.deepEqual(await store.scheduledFollowupPaths(owner, run, () => false, signal, edits), [])
  await writeFile(original, 'unregistered change')
  assert.deepEqual(await store.scheduledFollowupPaths(owner, run, () => true, signal, edits), [])
  await writeFile(original, 'other')
  await assert.rejects(store.readScheduledDelivery(owner, run.taskId, registered, signal, 32), /PREVIEW_FILE_CHANGED/)
  await rename(join(root, 'reports'), join(root, 'original-reports'))
  await symlink(join(root, 'original-reports'), join(root, 'reports'), process.platform === 'win32' ? 'junction' : 'dir')
  assert.deepEqual(await store.scheduledFollowupPaths(owner, run, () => true, signal), [])
  await assert.rejects(store.readScheduledDelivery(owner, run.taskId, registered, signal, 32), { reason: 'link' })
  const image = { id: 'image', path: 'chart.png', format: 'png', size: 5, sha256, nodeRunId: 'node-run', validatedAt: 1,
    sourceArtifact: { kind: 'image' as const, artifactId: 'asset-1', sha256 }, snapshot: { sha256, size: 5, source: 'confirmed' as const } }
  const snapshots = join(new ScopePath(root).taskDir(owner, run.taskId), 'delivery-snapshots')
  await mkdir(snapshots)
  await writeFile(join(snapshots, `${sha256}.png`), 'hello')
  const node = checkpoint.state.nodes[0]!
  await plans.save(owner, { ...plan, nodes: [{ ...plan.nodes[0]!, deliverables: [
    { id: 'image', name: 'Chart', path: 'chart.png', format: 'png', contentOutline: ['Chart'], acceptanceCriteria: ['Chart'] },
  ] }] })
  await checkpoints.save(owner, { ...checkpoint, state: { ...checkpoint.state, nodes: [
    { ...node, delivery: { ...node.delivery!, finalFiles: [file, image] } },
  ] } })
  const media = await store.scheduledDeliveries(owner, run)
  assert.deepEqual(await store.scheduledFollowupPaths(owner, run, () => true, signal), [])
  assert.deepEqual(media.map(item => item.file.id), ['image'])
  assert.equal((await store.readScheduledDelivery(owner, run.taskId, media[0]!, signal, 32)).source, 'snapshot')
  await assert.rejects(store.read(owner, 'task', image, root), /INVALID_DELIVERY_RECORD/)
  await plans.save(owner, { ...plan, scheduledOrigin: undefined })
  assert.equal(await store.getDelivery(owner, 'task', 'node', 'report'), null)
  assert.deepEqual(await store.deliverySaveIntents(owner, 'task'), [])
  await plans.save(owner, plan)
  for (const path of ['other/report.md', 'reports/../report.md', 'reports/report.txt']) {
    const node = checkpoint.state.nodes[0]!
    await checkpoints.save(owner, { ...checkpoint, state: { ...checkpoint.state, nodes: [
      { ...node, delivery: { ...node.delivery!, finalFiles: [{ ...file, path }] } },
    ] } })
    assert.equal(await store.getDelivery(owner, 'task', 'node', 'report'), null, path)
    assert.deepEqual(await store.deliverySaveIntents(owner, 'task'), [], path)
  }
})

async function conversationFixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'sep-conv-preview-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const workspace = join(root, 'workspace')
  await mkdir(workspace)
  const path = join(workspace, 'report.MD')
  await writeFile(path, '# conversation report')
  const owner = { memberId: 'member', enterpriseId: 'enterprise' }
  const task: TaskReadView = { id: 'task', title: 'Report', prompt: 'Report', workDir: workspace,
    status: 'running', createdAt: 1, startedAt: 1, completedAt: null, error: null, logs: [],
    files: [path], ownerId: owner.memberId, ownerEnterpriseId: owner.enterpriseId,
    subscriptionId: 'sub', activeRunId: 'run', workType: { state: 'resolved', kind: 'conversation' } }
  const store = new DocumentPreviewStore(root, new WorkPlanStore(root), new ArrangementCheckpointStore(root))
  return { root, workspace, path, owner, task, store }
}

test('conversation previews read registered task files without requiring a DAG or completed task', async t => {
  const f = await conversationFixture(t)
  const first = await f.store.readConversation(f.owner, f.task, 'task-file-0')
  assert.ok(first)
  assert.equal(await f.store.getConversationPath(f.owner, f.task, 'task-file-0'), await realpath(f.path))
  assert.equal(first.name, 'report.MD')
  assert.equal(first.format, 'md')
  assert.equal(Buffer.from(first.bytes).toString(), '# conversation report')
  await writeFile(f.path, '# updated report')
  const second = await f.store.readConversation(f.owner, f.task, 'task-file-0')
  assert.notEqual(second?.version, first.version)
  const relative = await f.store.readConversation(f.owner, { ...f.task, files: ['report.MD'] }, 'task-file-0')
  assert.equal(relative?.version, second?.version)
})

test('scans and opens a default-workspace result stored with a Windows short parent path', { skip: process.platform !== 'win32' }, async t => {
  const f = await conversationFixture(t)
  const workspace = new ScopePath(f.root).defaultWorkspaceDir(f.owner, f.task.id)
  await mkdir(workspace, { recursive: true })
  const canonical = await realpath(workspace)
  if (canonical.toLowerCase() === workspace.toLowerCase()) return t.skip('temporary workspace has no short parent path')

  const artifacts = new ConversationArtifactStore()
  const directory = await artifacts.prepare(workspace, f.task.id)
  assert.equal(directory.status, 'ready')
  const path = join(workspace, directory.relativePath, 'report.md')
  await writeFile(path, '# generated report')
  const [file] = await artifacts.scan(workspace, f.task.id)
  assert.equal(file, '成果/task/report.md')
  const task = { ...f.task, workDir: canonical, files: [file!, path] }
  const results = new ResultFileStore(f.root, f.store, async () => task)
  for (const fileId of ['task-file-0', 'task-file-1']) {
    assert.equal((await f.store.readConversation(f.owner, task, fileId))?.bytes.toString(), '# generated report')
    assert.equal(await results.revealPath(f.owner, { taskId: task.id, fileId }), await realpath(path))
  }

  const link = join(workspace, 'linked')
  await symlink(join(canonical, directory.relativePath), link, 'junction')
  task.files.push(join(link, 'report.md'))
  await assert.rejects(f.store.readConversation(f.owner, task, 'task-file-2'), { reason: 'link' })
})

test('a failed scheduled occurrence exposes its actual output files without final delivery receipts', async t => {
  const f = await conversationFixture(t)
  const workDir = join(await realpath(f.root), 'scheduled-occurrence')
  const outputDir = join(workDir, '成果', 'run', '2026-11-30')
  await mkdir(outputDir, { recursive: true })
  const article = join(outputDir, '今日公众号文章.md')
  await writeFile(article, '# article')
  await writeFile(join(outputDir, '朋友圈文案.md'), 'draft')
  await writeFile(join(outputDir, 'cover.png.part'), 'incomplete')
  await mkdir(join(workDir, '.pi-runs'))
  await writeFile(join(workDir, '.pi-runs', 'session.json'), 'private')
  await symlink(f.workspace, join(workDir, 'alias'), process.platform === 'win32' ? 'junction' : 'dir')
  const task: TaskReadView = { ...f.task, workDir, status: 'failed', files: [article, f.path], activeRunId: null,
    workType: { state: 'resolved', kind: 'arrangement' }, scheduledOrigin: { definitionId: 'schedule', occurrenceId: 'occurrence' } }
  const files = await listArrangementOutputFiles(task)
  assert.deepEqual(files.map(file => file.path).sort(), ['成果/run/2026-11-30/今日公众号文章.md', '成果/run/2026-11-30/朋友圈文案.md'])
  const articleId = files.find(file => file.path.endsWith('今日公众号文章.md'))!.id
  const preview = await f.store.readConversation(f.owner, task, articleId)
  assert.equal(preview?.bytes.toString(), '# article')
  assert.equal(preview?.source, 'arrangement-output')
  const resultFiles = new ResultFileStore(f.root, f.store, async () => task)
  assert.equal(await resultFiles.revealPath(f.owner, { taskId: task.id, fileId: articleId }), article)
  assert.equal(await f.store.getConversationPath({ ...f.owner, memberId: 'other' }, task, articleId), null)
  assert.equal(await f.store.getConversationPath(f.owner, task, `output-${'a'.repeat(64)}`), null)
  await rename(article, join(outputDir, 'renamed.md'))
  assert.equal(await f.store.getConversationPath(f.owner, task, articleId), null)
  assert.deepEqual(await listArrangementOutputFiles({ ...task, workDir: f.workspace, files: [] }), [])
})

test('historical scheduled outputs can be listed, previewed and opened through the verified profile alias', async t => {
  const f = await conversationFixture(t)
  const alias = join(f.root, 'profile-alias')
  await symlink(f.root, alias, 'junction')
  const parent = new ScopePath(alias).defaultWorkspaceDir(f.owner, 'parent')
  const workDir = join(parent, 'scheduled-occurrence')
  await mkdir(workDir, { recursive: true })
  const registered = join(workDir, 'registered.md'), extra = join(workDir, 'extra.md')
  await writeFile(registered, 'registered')
  await writeFile(extra, 'extra')
  await symlink(f.workspace, join(workDir, 'other'), 'junction')
  const task: TaskReadView = { ...f.task, workDir, files: [registered], workType: { state: 'resolved', kind: 'arrangement' },
    scheduledOrigin: { definitionId: 'schedule', occurrenceId: 'occurrence' } }
  const files = await listArrangementOutputFiles(task, f.root)
  assert.deepEqual(files.map(file => file.path).sort(), ['extra.md', 'registered.md'])
  assert.deepEqual(files, await listArrangementOutputFiles({ ...task, workDir: await realpath(workDir), files: [await realpath(registered)] }, f.root))
  const fileId = files.find(file => file.path === 'extra.md')!.id
  const results = new ResultFileStore(f.root, f.store, async () => task)
  assert.equal(await results.revealPath(f.owner, { taskId: task.id, fileId }), await realpath(extra))
  assert.equal((await f.store.readConversation(f.owner, task, fileId))?.bytes.toString(), 'extra')
  assert.equal(await f.store.getConversationPath({ ...f.owner, memberId: 'other' }, task, fileId), null)
  assert.deepEqual(await listArrangementOutputFiles({ ...task, files: [] }, f.workspace), [])
  await rename(workDir, join(parent, 'moved'))
  await symlink(f.workspace, workDir, 'junction')
  assert.deepEqual(await listArrangementOutputFiles({ ...task, files: [] }, f.root), [])
})

test('a shared arrangement workspace exposes registered files only', async t => {
  const f = await conversationFixture(t)
  await writeFile(join(f.workspace, 'unrelated.md'), 'not an output')
  const files = await listArrangementOutputFiles({ ...f.task, files: ['report.MD', f.path, 'missing.md'] })
  assert.deepEqual(files.map(file => file.path), ['report.MD'])
})

test('external conversation preview verifies the receipt, not the name or directory alone', async t => {
  const { root, owner, store, task } = await conversationFixture(t)
  const folder = await realpath(root)
  const path = join(folder, 'external.txt')
  const bytes = Buffer.from('approved text')
  await writeFile(path, bytes)
  const info = await lstat(path, { bigint: true })
  const receipt = { size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex'), identity: `${info.dev}:${info.ino}:${info.birthtimeNs}` }
  const registered = { ...task, files: [path], externalFileReceipts: { [path]: receipt } }
  const id = 'task-file-0'
  assert.deepEqual((await store.readConversation(owner, registered, id))?.bytes, bytes)
  assert.equal(await store.getConversationPath(owner, registered, id), path)
  assert.equal(await store.readConversation({ ...owner, memberId: 'foreign' }, registered, id), null)
  await assert.rejects(store.readConversation(owner, { ...registered, externalFileReceipts: {} }, id), { reason: 'outside' })
  await writeFile(path, 'different txt')
  await assert.rejects(store.readConversation(owner, registered, id), { reason: 'changed' })
  await writeFile(path, bytes)
  await rename(path, join(folder, 'moved.txt'))
  await writeFile(path, bytes)
  await assert.rejects(store.getConversationPath(owner, registered, id), { reason: 'changed' })
})

test('conversation previews reject foreign owners, non-conversations, forged identities and workspace escapes', async t => {
  const f = await conversationFixture(t)
  for (const task of [
    { ...f.task, ownerId: 'other' }, { ...f.task, ownerEnterpriseId: 'other' },
    { ...f.task, workType: { state: 'resolved', kind: 'arrangement' } as const },
    { ...f.task, workType: { state: 'unavailable' } as const }, { ...f.task, workDir: null },
  ]) assert.equal(await f.store.readConversation(f.owner, task, 'task-file-0'), null)
  for (const id of ['task-file-1', 'other-file-0', 'task-file-00', f.path]) {
    assert.equal(await f.store.readConversation(f.owner, f.task, id), null)
  }
  const outside = join(f.root, 'private.md')
  await writeFile(outside, 'private')
  for (const path of [outside, '../private.md']) {
    await assert.rejects(f.store.readConversation(f.owner, { ...f.task, files: [path] }, 'task-file-0'))
  }
  const linked = join(f.workspace, 'linked')
  await symlink(f.root, linked, process.platform === 'win32' ? 'junction' : 'dir')
  await assert.rejects(f.store.readConversation(f.owner, { ...f.task, files: [join(linked, 'private.md')] }, 'task-file-0'))
})

test('preview and output location accept absolute paths through a workspace alias and its real path', async t => {
  const f = await conversationFixture(t)
  const alias = join(f.root, 'workspace-alias')
  await symlink(f.workspace, alias, process.platform === 'win32' ? 'junction' : 'dir')
  const canonical = await realpath(f.path)
  for (const file of [join(alias, 'report.MD'), canonical, 'report.MD']) {
    const task = { ...f.task, workDir: alias, files: [file] }
    assert.equal(await f.store.getConversationPath(f.owner, task, 'task-file-0'), canonical)
    assert.equal((await f.store.readConversation(f.owner, task, 'task-file-0'))?.name, 'report.MD')
  }
})

test('preview and output location both reject a directory link even when its target stays inside the workspace', async t => {
  const f = await conversationFixture(t)
  const internal = join(f.workspace, 'internal'), linked = join(f.workspace, 'linked')
  await mkdir(internal)
  await writeFile(join(internal, 'report.md'), '# in workspace')
  await symlink(internal, linked, process.platform === 'win32' ? 'junction' : 'dir')
  const task = { ...f.task, files: ['linked/report.md'] }
  await assert.rejects(f.store.getConversationPath(f.owner, task, 'task-file-0'), { reason: 'link' })
  await assert.rejects(f.store.readConversation(f.owner, task, 'task-file-0'), { reason: 'link' })
})

test('conversation previews reject missing, empty and oversized files without creating snapshots', async t => {
  const f = await conversationFixture(t)
  await writeFile(f.path, '')
  await assert.rejects(f.store.readConversation(f.owner, f.task, 'task-file-0'))
  await truncate(f.path, 64 * 1024 * 1024 + 1)
  await assert.rejects(f.store.readConversation(f.owner, f.task, 'task-file-0'))
  await rm(f.path)
  await assert.rejects(f.store.readConversation(f.owner, f.task, 'task-file-0'))
  assert.equal(await f.store.getDelivery(f.owner, 'task', 'node', 'report'), null)
})

test('output locations support any format without reading bytes and reject foreign or escaped files', async t => {
  const f = await conversationFixture(t)
  const archive = join(f.workspace, 'result.zip')
  await writeFile(archive, '')
  const task = { ...f.task, files: [archive] }
  assert.equal(await f.store.getConversationPath(f.owner, task, 'task-file-0'), await realpath(archive))
  assert.equal(await f.store.getConversationPath(f.owner, { ...task, files: ['result.zip'] }, 'task-file-0'), await realpath(archive))
  assert.equal(await f.store.getConversationPath(f.owner, { ...task, ownerId: 'other' }, 'task-file-0'), null)
  assert.equal(await f.store.getConversationPath(f.owner, task, 'other-file-0'), null)
  const outside = join(f.root, 'private.zip')
  await writeFile(outside, '')
  const internal = join(f.root, 'internal')
  await mkdir(internal)
  const internalFile = join(internal, 'result.zip')
  await writeFile(internalFile, '')
  const linked = join(f.workspace, 'linked')
  await symlink(f.root, linked, process.platform === 'win32' ? 'junction' : 'dir')
  const linkedInside = join(f.workspace, 'linked-internal')
  await symlink(internal, linkedInside, process.platform === 'win32' ? 'junction' : 'dir')
  for (const path of [outside, '../private.zip', join(linked, 'private.zip'), join(linkedInside, 'result.zip'), f.workspace]) {
    await assert.rejects(f.store.getConversationPath(f.owner, { ...task, files: [path] }, 'task-file-0'))
  }
  await rm(archive)
  await assert.rejects(f.store.getConversationPath(f.owner, task, 'task-file-0'))
})
