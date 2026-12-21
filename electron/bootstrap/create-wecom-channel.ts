import { basename, isAbsolute, relative } from 'node:path'
import type { ConnectorEncryption } from '../data/connector-store'
import { readWorkspaceFile } from '../data/arrangement-delivery-files'
import { isSafeDeliveryPath } from '../domain/arrangement-plan'
import { ConnectorStore } from '../data/connector-store'
import type { AttachmentStore } from '../data/attachment-store'
import { mimeFor } from '../data/attachment-store'
import { WecomChannelStore } from '../data/wecom-channel-store'
import { ConversationQueueStore } from '../data/conversation-queue-store'
import type { TaskRunStore } from '../data/task-run-store'
import { captureWechatWorkspace } from '../data/wechat-workspace'
import { ConversationContextStore } from '../domain/conversation-context'
import { readWechatRunResult } from '../service/wechat-run-result'
import type { EmployeeAuthorizer } from '../service/employee-authorizer'
import type { TaskService } from '../service/task-service'
import type { ConversationQueueService } from '../service/conversation-queue-service'
import type { ScopeSource } from '../service/scope-guard'
import { WecomChannelService } from '../service/wecom-channel-service'
import { openWecomTransport } from '../runtime/wecom-ws'

const deliveryCommand = /^\/回传成果[ \t]+(?=\S)/u
const maxFileBytes = 20 * 1024 * 1024

export function createWecomChannel(options: {
  userDataDir: string
  encryption: ConnectorEncryption
  scope: ScopeSource
  employees: EmployeeAuthorizer
  tasks: TaskService
  queue: ConversationQueueService
  runs: TaskRunStore
  attachments: AttachmentStore
}): WecomChannelService {
  const queues = new ConversationQueueStore(options.userDataDir)
  const channel = new WecomChannelService({
    scope: () => options.scope.currentScope(),
    settings: new WecomChannelStore(new ConnectorStore(options.userDataDir, options.encryption, 'wecom-channel')),
    open: openWecomTransport,
    authorizeModel: async id => Boolean(await options.employees.authorizeModel(id)),
    resolveDefaultModel: async () => (await options.employees.listAvailableGeneralModels())[0]?.modelId,
    async taskExists(owner, taskId) {
      const task = await options.tasks.get(taskId).catch(() => undefined)
      return task?.ownerId === owner.memberId && task.ownerEnterpriseId === owner.enterpriseId
    },
    async deliverFiles({ owner, revision, taskId, runId, message, transport, signal }) {
      if (message.chatId || !deliveryCommand.test(message.text)) return
      const assert = () => { signal.throwIfAborted(); channel.assertTurn(owner, revision, taskId) }
      const task = await options.tasks.get(taskId)
      assert()
      if (task.ownerId !== owner.memberId || task.ownerEnterpriseId !== owner.enterpriseId || !task.workDir) return
      const indexes = [...new Set(task.conversationFileDeliveries?.filter(row => row.runId === runId)
        .flatMap(row => row.fileIndexes) ?? [])]
      if (!indexes.length) return '本轮没有已登记的成果文件。'
      if (indexes.length > 5) return '本轮成果超过 5 个，未回传，请在元机查看。'
      // Read only host-registered output paths of this run, in the private task workspace.
      const workspace = await captureWechatWorkspace(task.workDir, options.userDataDir, taskId)
      let sent = 0
      for (const index of indexes) {
        const file = task.files[index]
        const path = file && isAbsolute(file) ? relative(workspace.path, file).replaceAll('\\', '/') : file
        if (!path || !isSafeDeliveryPath(path) || path.split('/').some(part => part.startsWith('.'))) break
        try {
          const bytes = await readWorkspaceFile(workspace.path, path, signal, false, maxFileBytes)
          assert()
          await transport.sendFile(message.sender, basename(path), bytes, signal)
          sent++
        } catch {
          assert()
          return `企微已确认提交 ${sent} 个文件，剩余文件发送失败或结果未确认，请勿自动重发。`
        }
      }
      return sent === indexes.length ? `企微已确认提交 ${sent} 个成果文件。` : `企微已确认提交 ${sent} 个文件，其余文件不在允许回传的范围。`
    },
    async run({ owner, revision, modelId, taskId, runId, message, transport, signal }) {
      const assert = () => {
        signal.throwIfAborted()
        channel.assertTurn(owner, revision, taskId)
      }
      assert()
      const queue = await queues.get(owner, taskId)
      assert()
      const entry = queue?.entries.find(item => item.id === runId && item.wecom?.revision === revision)
      if (entry) {
        if (entry.status === 'cancelled' || (await options.runs.get(owner, taskId, runId))?.outcome === 'stopped') return { state: 'cancelled' }
        assert()
        if (entry.status === 'failed') return { state: 'failed' }
        return readWechatRunResult(options.runs, new ConversationContextStore(options.runs.getTaskDir(owner, taskId)),
          { owner, taskId, runId, bindingId: revision }, signal)
      }
      const model = await options.employees.authorizeModel(modelId)
      assert()
      if (!model) return { state: 'failed' }
      const prompt = message.chatId ? message.text : message.text.replace(deliveryCommand, '')
      await options.tasks.createEmptyConversation(owner, taskId, model,
        path => captureWechatWorkspace(path, options.userDataDir, taskId), assert, 'workspace-edit',
        message.chatId ? '企业微信 · 群聊' : '企业微信 · 我的助手')
      assert()
      const attachments = []
      if (message.media.length) {
        const session = await options.attachments.begin(owner, { kind: 'conversation', taskId })
        try {
          let total = 0
          for (const item of message.media) {
            const downloaded = await transport.download(item, signal)
            assert()
            total += downloaded.bytes.length
            if (total > 50 * 1024 * 1024) throw new Error('企业微信附件总量超过限制')
            const file = await options.attachments.importBytes(owner, session.sessionId, downloaded.bytes, downloaded.name, mimeFor(downloaded.name), 'picker')
            attachments.push({ attachmentId: file.attachmentId, sha256: file.sha256 })
          }
          assert()
          const snapshot = await options.attachments.freeze(owner, taskId, session.sessionId, attachments)
          assert()
          await options.queue.enqueue(taskId, { id: runId, prompt: prompt || '请处理本次发送的附件。',
            wecom: { revision, group: Boolean(message.chatId) } }, async () => {
            assert()
            return { mode: 'strict', knowledge: { mode: 'none', knowledgeBaseIds: [] }, attachmentRefs: snapshot.attachments }
          })
        } finally { await options.attachments.cancel(owner, session.sessionId).catch(() => undefined) }
      } else {
        await options.queue.enqueue(taskId, { id: runId, prompt, wecom: { revision, group: Boolean(message.chatId) } }, async () => {
          assert()
          return { mode: 'strict', knowledge: { mode: 'none', knowledgeBaseIds: [] } }
        })
      }
      return { state: 'pending' }
    },
  })
  return channel
}
