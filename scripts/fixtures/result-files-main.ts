import '../../electron/common/undici-polyfill'
import { app, BrowserWindow, clipboard, ipcMain } from 'electron'
import { createHash } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { basename, join, resolve } from 'node:path'
import { WorkPlanStore } from '../../electron/data/work-plan-store'
import { AttachmentStore } from '../../electron/data/attachment-store'
import { AttachmentService } from '../../electron/service/attachment-service'
import { DocumentPreviewService } from '../../electron/service/document-preview-service'
import { createDocumentPreviewRuntime } from '../../electron/bootstrap/create-document-preview-runtime'
import { zipSync, strToU8 } from 'fflate'
import { ArrangementCheckpointStore } from '../../electron/data/arrangement-checkpoint-store'
import { DocumentPreviewStore } from '../../electron/data/document-preview-store'
import { ResultFileStore } from '../../electron/data/result-file-store'
import { ResultArchiveStore, type GeneratedMediaOutput } from '../../electron/data/result-archive-store'
import { MediaStore } from '../../electron/data/media-store'
import { VideoStore } from '../../electron/data/video-store'
import { ResultFileService } from '../../electron/service/result-file-service'
import { ResultArchiveService } from '../../electron/service/result-archive-service'
import { installResultFileProtocol, registerResultFileScheme } from '../../electron/bootstrap/result-file-protocol'
import type { WorkPlan } from '../../electron/domain/arrangement-plan'
import type { TaskReadView } from '../../src/shared/types'
import { resultFileActionSchema } from '../../src/shared/result-files'
import * as fixture from '../../src/shared/fixtures/media-video-v1.json'
import { seedConversationResults } from './result-files-conversation'
import { installSpeechPermissions } from '../../electron/bootstrap/speech-permissions'

registerResultFileScheme()
const root = process.env.SEP_RESULT_TEST_ROOT!
app.setPath('userData', join(root, 'profile'))
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required')

function attachmentPdf(): Buffer {
  const objects = ['<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 240] /Contents 4 0 R >>']
  const content = '0.1 0.4 0.6 rg 25 90 250 50 re f\n'
  objects.push(`<< /Length ${content.length} >>\nstream\n${content}endstream`)
  let pdf = '%PDF-1.4\n'
  const offsets = objects.map((object, index) => {
    const offset = pdf.length
    pdf += `${index + 1} 0 obj\n${object}\nendobj\n`
    return String(offset).padStart(10, '0') + ' 00000 n \n'
  })
  return Buffer.from(`${pdf}xref\n0 5\n0000000000 65535 f \n${offsets.join('')}trailer\n<< /Size 5 /Root 1 0 R >>\nstartxref\n${pdf.length}\n%%EOF\n`)
}

function attachmentWave(): Buffer {
  const rate = 8000, sampleCount = rate * 3
  const wav = Buffer.alloc(44 + sampleCount * 2)
  wav.write('RIFF', 0); wav.writeUInt32LE(wav.length - 8, 4); wav.write('WAVEfmt ', 8)
  wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22)
  wav.writeUInt32LE(rate, 24); wav.writeUInt32LE(rate * 2, 28); wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34)
  wav.write('data', 36); wav.writeUInt32LE(sampleCount * 2, 40)
  return wav
}

const attachmentWorkbook = () => zipSync({
  'xl/workbook.xml': strToU8('<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Sales" sheetId="1" r:id="rId1"/></sheets></workbook>'),
  'xl/_rels/workbook.xml.rels': strToU8('<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>'),
  'xl/worksheets/sheet1.xml': strToU8('<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>Revenue</t></is></c><c r="B1"><f>40+2</f><v>42</v></c></row></sheetData></worksheet>'),
})

void app.whenReady().then(async () => {
  const workspace = join(root, 'workspace')
  await mkdir(workspace, { recursive: true })
  const owner = { memberId: 'member', enterpriseId: 'enterprise' }
  let scope: typeof owner | null = owner
  const files = [
    { id: 'image', path: 'product.png', format: 'png', bytes: await readFile(resolve('build/icon.png')) },
    { id: 'video', path: 'product.mp4', format: 'mp4', bytes: Buffer.from(fixture.mediaFixture.base64, 'base64') },
    { id: 'document', path: 'brief.md', format: 'md', bytes: Buffer.from('# Product brief\nAccepted final file.') },
  ]
  await Promise.all(files.map(file => writeFile(join(workspace, file.path), file.bytes)))
  const localVideoPath = 'local-edit.mp4'
  const damagedVideoPath = 'damaged-edit.mp4'
  const localVideoFixture = process.env.SEP_RESULT_TEST_LOCAL_VIDEO
  await writeFile(join(workspace, localVideoPath), localVideoFixture ? await readFile(localVideoFixture) : files[1]!.bytes)
  await writeFile(join(workspace, damagedVideoPath), 'Invalid video fixture')
  const stepFixture = process.env.SEP_RESULT_TEST_STEP
  const stepName = stepFixture && process.env.SEP_RESULT_TEST_CADGEN ? basename(stepFixture) : 'enclosure.step'
  if (stepFixture) await writeFile(join(workspace, stepName), await readFile(stepFixture))
  const scopeSource = { currentScope: () => scope }
  const archive = new ResultArchiveService(new ResultArchiveStore(root), scopeSource, () => root, () => 0)
  const generated = join(root, 'generated')
  await mkdir(generated)
  await archive.configure(async () => generated)
  const generatedMedia: GeneratedMediaOutput = {
    prepare: (account, file, name, when, _startedAt, _runId, subscriptionId) =>
      archive.store.prepareGeneratedMedia(account, file, { title: 'Product media', name, when, startedAt: Date.now(), subscriptionId }, archive.assertOwner(account)),
    path: (account, file, sub) => archive.store.generatedMediaPath(account, file, sub, archive.assertOwner(account)),
  }
  const conversation = await seedConversationResults(root, owner, files[0].bytes, files[1].bytes, generatedMedia)
  const plans = new WorkPlanStore(root)
  const checkpoints = new ArrangementCheckpointStore(root)
  const plan: WorkPlan = {
    id: 'results-test', schemaVersion: 1, sourceDraftId: 'draft', sourceDraftRevision: 1, owner,
    mode: 'auto', title: 'Product media', goal: 'Product media', conversation: null,
    nodes: [{ id: 'node', subscriptionId: 'sub', modelId: 'model', title: 'Product media', instruction: 'Produce', expectedOutput: 'Files',
      dependsOn: [], skillIds: [], requiresUserConfirmation: false,
      deliverables: files.map(file => ({ id: file.id, path: file.path, name: file.id, format: file.format, contentOutline: ['Final'], acceptanceCriteria: ['Saved'] })) }],
    workspace: { mode: 'shared', path: workspace },
    permissions: { preset: 'workspace-edit', allowedTools: [], allowedPaths: [], deniedPaths: [], requireApprovalFor: [], commandPolicy: 'disabled' },
    confirmedInputs: [], planHash: 'hash', createdAt: 1,
  }
  await plans.save(owner, plan)
  await checkpoints.save(owner, {
    version: 1, taskId: plan.id, owner, planHash: plan.planHash, activeRunId: null, updatedAt: 1,
    state: { status: 'completed', failureNodeIds: [], interruptionReason: null,
      nodes: [{ nodeId: 'node', status: 'completed', attempt: 1, error: null, output: null,
        delivery: { validationAttempts: 1, issues: [], finalFiles: files.map(file => ({
          id: file.id, path: file.path, format: file.format, size: file.bytes.length,
          sha256: createHash('sha256').update(file.bytes).digest('hex'), nodeRunId: 'node-run', validatedAt: 1,
        })) } }] },
  })
  const task: TaskReadView = { id: plan.id, title: plan.title, prompt: plan.goal, workDir: workspace,
    status: 'completed', createdAt: 1, startedAt: 1, completedAt: 2, error: null, logs: [], files: [],
    ownerId: owner.memberId, ownerEnterpriseId: owner.enterpriseId, subscriptionId: 'sub', activeRunId: null,
    workType: { state: 'resolved', kind: 'arrangement' } }
  const attachments = new AttachmentService(new AttachmentStore(root), scopeSource.currentScope)
  const attachmentSession = await attachments.beginSession({ kind: 'compose', composerId: 'attachment-preview-test' })
  const testWorkbook = process.env.SEP_RESULT_TEST_LARGE_WORKBOOK
  const extraAttachments = [['summary.pdf', attachmentPdf()], ['interview.wav', attachmentWave()], ['sales.xlsx', attachmentWorkbook()], ['bundle.zip', zipSync({})],
    ...(testWorkbook ? [['large.xlsx', await readFile(testWorkbook)] as const] : [])] as const
  await Promise.all(extraAttachments.map(([name, bytes]) => writeFile(join(workspace, name), bytes)))
  const imported = (await attachments.importFiles(attachmentSession.sessionId, 'test-attachments', [...files.map(file => file.path), ...extraAttachments.map(([name]) => name)].map(name => join(workspace, name)))).map(result => result.item)
  await attachments.claimTask(attachmentSession.sessionId, 'conversation-attachments-test', imported.map(({ attachmentId, sha256 }) => ({ attachmentId, sha256 })))
  const store = new ResultFileStore(root, new DocumentPreviewStore(root, plans, checkpoints), async taskId => {
    if (taskId === 'conversation-cad-test' && stepFixture) return { ...task, id: taskId, files: [stepName],
      workType: { state: 'resolved', kind: 'conversation' } }
    if (['conversation-local-video-test', 'conversation-test', 'conversation-attachments-test'].includes(taskId)) return { ...task, id: taskId,
      files: taskId === 'conversation-local-video-test' ? [localVideoPath, damagedVideoPath] : [], workType: { state: 'resolved', kind: 'conversation' } }
    return task
  }, new MediaStore(root), new VideoStore(root, undefined, generatedMedia), undefined, (scope, request) => attachments.resolveMediaPreview(scope, request))
  const service = new ResultFileService({
    scope: scopeSource, store, archive,
    reveal: path => { revealed.push(path) },
    ...(process.env.SEP_RESULT_TEST_CADGEN ? {
      openCadApp: (file, signal, assert) => import('../../electron/runtime/cadgen-inline-preview')
        .then(({ openCadgenInlinePreview }) => openCadgenInlinePreview(file, signal, assert)),
    } : {}),
  })
  const documentRuntime = createDocumentPreviewRuntime()
  const documentService = new DocumentPreviewService({
    scope: scopeSource,
    getDelivery: async () => null, getDeliveryPath: async () => null,
    openFileDirectory: async () => undefined,
    read: async () => { throw new Error('Not used in this fixture') },
    readAttachmentPreview: input => attachments.readDocumentPreview(input),
    render: (format, bytes) => documentRuntime.render(format, bytes),
  })
  const revealed: string[] = []
  const requests: Array<{ method: string; range: string | null; status: number }> = []
  installResultFileProtocol({ handle: async request => {
    const response = await service.handle(request)
    requests.push({ method: request.method, range: request.headers.get('range'), status: response.status })
    return response
  } })
  const invoke = <T>(name: string, operation: (input: T) => Promise<unknown>) => ipcMain.handle(`result-test:${name}`, async (_event, input: unknown) => {
    try { return { success: true, data: await operation(input as T) } }
    catch { return { success: false, error: { message: 'Result file unavailable' } } }
  })
  invoke('preview', service.preview.bind(service))
  const releasedPreviews: string[] = []
  invoke('release', async (input: Parameters<typeof service.release>[0]) => {
    await service.release(input)
    releasedPreviews.push(input.url)
  })
  invoke('cad-preview-tool', service.cadPreviewTool.bind(service))
  invoke('attachment-image', async (input: import('../../src/shared/attachment-contracts').AttachmentPreviewRequest) => 'taskId' in input
    ? attachments.previewTaskAttachment(input.taskId, input.attachmentId, input.sha256)
    : attachments.previewDraftAttachment(input.sessionId, input.attachmentId, input.sha256))
  const selectTestAttachments = async () => attachments.listSession(attachmentSession.sessionId)
  invoke('select-attachments', selectTestAttachments)
  invoke('remove-attachment', async (input: { sessionId: string; attachmentId: string }) => attachments.removeFromSession(input.sessionId, input.attachmentId))
  ipcMain.handle('result-test:attachments', () => imported)
  const revealCalls: unknown[] = []
  invoke('reveal', async (input: Parameters<typeof service.reveal>[0]) => { revealCalls.push(input); await service.reveal(input) })
  invoke('document-preview', async (input: Parameters<typeof documentService.preview>[0]) => 'attachmentId' in input || 'wechatPreviewId' in input ? documentService.preview(input)
    : service.withFile(input, async file => ({
      name: file.name, format: 'md', version: file.version, source: 'verified-original', content: { kind: 'markdown', text: await readFile(file.path, 'utf8') },
    })))
  const openCalls: Array<{ action: string; path: string }> = []
  invoke('action', async raw => {
    const input = resultFileActionSchema.parse(raw)
    if (input.action === 'copy-path') await service.copyPath(input.file, path => clipboard.writeText(path))
    else if (input.action === 'open') await service.openDefault(input.file, async path => { openCalls.push({ action: input.action, path }); return '' })
    else if (input.action === 'open-with') return { cancelled: !await service.openWith(input.file, async path => {
      openCalls.push({ action: input.action, path }); return false
    }) }
    else throw new Error('Unexpected fixture action')
  })
  const blockedRequests: string[] = []
  ipcMain.handle('result-test:state', () => ({ revealed, revealCalls, openCalls, requests, blockedRequests, releasedPreviews, imagePath: conversation.imagePath, videoPath: conversation.videoPath }))
  ipcMain.handle('result-test:images', (_event, taskId: string) => ({ success: true, data: taskId === 'conversation-test' ? conversation.images
    : taskId === 'conversation-replay-image' ? conversation.replayImages
      : { capabilities: null, unavailableReason: null, assets: [], selectedReferenceIds: [], jobs: [], archived: false } }))
  ipcMain.handle('result-test:videos', (_event, taskId: string) => ({ success: true, data: taskId === 'conversation-test' ? conversation.videos
    : taskId === 'conversation-replay-video' ? conversation.replayVideos : null }))
  ipcMain.handle('result-test:logout', () => { scope = null; service.clear() })
  ipcMain.handle('result-test:replace', async () => writeFile(join(workspace, 'product.png'), 'changed'))
  const window = new BrowserWindow({ width: 1280, height: 900, show: false,
    webPreferences: { preload: process.env.SEP_RESULT_TEST_PRELOAD!, contextIsolation: true, nodeIntegration: false, offscreen: true } })
  const testUrl = new URL(process.env.SEP_RESULT_TEST_URL!)
  if (testUrl.protocol !== 'http:' || testUrl.hostname !== '127.0.0.1') throw new Error('Result tests require a loopback fixture')
  window.webContents.session.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*'] }, (details, callback) => {
    const target = new URL(details.url)
    const cancel = target.origin !== testUrl.origin || !['GET', 'HEAD'].includes(details.method)
    if (cancel) blockedRequests.push(`${details.method} ${target.origin}`)
    callback({ cancel })
  })
  ipcMain.handle('result-test:secure', () => installSpeechPermissions(window, window.webContents.getURL()))
  await window.loadURL(testUrl.href)
})
app.on('window-all-closed', () => app.quit())
