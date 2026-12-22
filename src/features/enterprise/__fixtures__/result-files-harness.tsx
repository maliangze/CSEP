import { FeedbackProvider } from '../../../components/feedback/FeedbackProvider'
import { AttachmentComposer } from '../../../components/enterprise/attachments/AttachmentComposer'
import { ConversationMessagesView } from '../../../components/enterprise/ConversationMessages'
import { useEffect, useState } from 'react'
import type { AttachmentView } from '../../../shared/attachment-contracts'
import { WorkDetailPage } from '../../../pages/enterprise/WorkDetailPage'
import type { WorkDeliverable, WorkItem } from '../types'
import type { EnterpriseWorkspace } from '../useEnterpriseWorkspace'
import '../../../index.css'
import '../../../styles/enterprise.css'
import '../../../styles/work-hub.css'
import '../../../styles/work-detail.css'
import '../../../styles/arrange.css'

const files: WorkDeliverable[] = [
  { id: 'node:image', nodeId: 'node', deliverableId: 'image', name: 'product.png', format: 'png', path: '', note: '' },
  { id: 'node:video', nodeId: 'node', deliverableId: 'video', name: 'product.mp4', format: 'mp4', path: '', note: '' },
  { id: 'node:document', nodeId: 'node', deliverableId: 'document', name: 'brief.md', format: 'md', path: '', note: '' },
]

export function ResultFilesHarness() {
  const search = new URLSearchParams(window.location.search)
  const [cadStreaming, setCadStreaming] = useState(search.has('cadStreaming'))
  const replay = search.get('replay')
  const empty = search.has('empty')
  const cloud = search.has('cloud')
  const localVideo = search.has('local-video')
  const conversation = search.has('conversation') || replay !== null || empty || cloud || localVideo
  const work: WorkItem = {
    id: 'results-test', title: '商品主图与展示视频', goal: '制作商品主图与展示视频', kind: 'flow',
    workType: { state: 'resolved', kind: 'arrangement' }, status: 'completed', progress: 100,
    currentEmployeeId: 'employee', currentEmployeeName: '商品创作员工', steps: [], nextUserAction: null,
    createdAt: 1, startedAt: 1, completedAt: 2, updatedAt: 2, isActive: false, participants: [], deliverables: files, timeline: [], messages: [], activities: [],
    sharedContext: { goal: '商品主图与展示视频', confirmedInputs: [], previousResults: [], userNotes: [] },
    stopReason: null, workDir: null,
    arrangementExecution: { activeRunId: null, status: 'completed', updatedAt: 2, nodes: [] },
  }
  const item: WorkItem = conversation ? { ...work, id: replay ? `conversation-replay-${replay}` : empty || cloud ? 'conversation-empty' : localVideo ? 'conversation-local-video-test' : 'conversation-test', kind: 'conversation',
    ...(replay ? { status: 'failed', stopReason: '工作运行失败，请重试' } as const : {}),
    workType: { state: 'resolved', kind: 'conversation' }, deliverables: [], arrangementExecution: undefined,
    ...(cloud ? { cloudDocuments: [{ provider: 'kdocs' as const, fileId: 'pdf-1', name: '测试文档.pdf', url: 'https://kdocs.cn/l/Pdf1' }] } : {}),
    ...(localVideo ? {
      deliverables: ['local-edit.mp4', 'damaged-edit.mp4'].map((name, index) => ({
        id: `conversation-local-video-test-file-${index}`, name, format: 'mp4', path: name, note: '',
      })),
      messages: [{ id: 'local-video-reply', role: 'employee', runId: 'local-video-run', content: '本地剪辑已保存。', createdAt: 2 }],
      conversationFileDeliveries: [{ runId: 'local-video-run', callId: 'local-video-call', fileIndexes: [0] }],
    } : {}),
  } : work
  const workspace = { works: [item], employees: [], myEmployees: [], busy: false, canGoBack: false, attachmentScopeKey: 'result-test' } as unknown as EnterpriseWorkspace
  if (search.has('cad')) {
    const workDir = search.get('cad')!
    const name = search.get('cadFile') ?? 'enclosure.step'
    const modelPath = `${workDir.replaceAll('\\', '/')}/${name}`
    const viewerLink = `[在 CAD Viewer 中预览 STEP](http://127.0.0.1:3245/?file=${encodeURIComponent(modelPath)})`
    const cad: WorkItem = { ...work, id: 'conversation-cad-test', kind: 'conversation',
      workDir, workType: { state: 'resolved', kind: 'conversation' },
      isActive: cadStreaming, activeRunId: cadStreaming ? 'cad-run' : null,
      ...(cadStreaming ? { status: 'running' } : {}),
      deliverables: [{ id: 'conversation-cad-test-file-0', name, format: 'step', path: name, note: '' }],
      messages: [{ id: 'cad-reply', role: 'employee', runId: 'cad-run',
        content: cadStreaming ? '正在整理模型说明。' : `外壳已生成。\n\n${viewerLink}`, createdAt: 2 }],
      conversationFileDeliveries: [{ runId: 'cad-run', callId: 'cad-build', fileIndexes: [0] }],
    }
    return <FeedbackProvider><main className={search.has('dark') ? 'ent-shell dark' : 'ent-shell'}>
      <ConversationMessagesView work={cad} employees={[]} preparing={false} runs={[]} loading={false} error={null} onReload={() => undefined} />
      {cadStreaming && <button type="button" onClick={() => setCadStreaming(false)}>完成回复</button>}
    </main></FeedbackProvider>
  }
  if (search.has('attachments')) return <AttachmentHarness work={work} dark={search.has('dark')} />
  return <FeedbackProvider><main className={`ent-shell${search.has('dark') ? ' dark' : ''}`} style={{ height: '100dvh' }}><div className="ent-work-hub" style={{ flex: 1, minWidth: 0 }}>
    <WorkDetailPage workspace={workspace} workId={item.id} />
  </div></main></FeedbackProvider>
}

function AttachmentHarness({ work, dark }: { work: WorkItem; dark: boolean }) {
  const [listContainer, setListContainer] = useState<HTMLDivElement | null>(null)
  const [attachments, setAttachments] = useState<AttachmentView[]>([])
  useEffect(() => {
    const { resultTest } = window as Window & { resultTest?: { attachments(): Promise<AttachmentView[]> } }
    void resultTest?.attachments().then(setAttachments)
  }, [])
  const conversation: WorkItem = { ...work, id: 'conversation-attachments-test', kind: 'conversation', workType: { state: 'resolved', kind: 'conversation' },
    messages: [{ id: 'uploaded', role: 'user', createdAt: 1, content: '', attachments }] }
  return <FeedbackProvider><main className={`ent-shell${dark ? ' dark' : ''}`} style={{ minHeight: '100dvh', padding: 16 }}>
    <ConversationMessagesView work={conversation} employees={[]} preparing={false} runs={[]} loading={false} error={null} onReload={() => undefined} />
    <div className="ent-composer-attachments" ref={setListContainer} />
    <AttachmentComposer listContainer={listContainer} target={{ kind: 'compose', composerId: 'attachment-preview-test' }} onConnectorChange={() => undefined} />
  </main></FeedbackProvider>
}
