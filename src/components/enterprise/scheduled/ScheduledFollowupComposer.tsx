import { useState, type ComponentProps } from 'react'
import type { WorkItem } from '../../../features/enterprise/types'
import type { EnterpriseWorkspace } from '../../../features/enterprise/useEnterpriseWorkspace'
import { defaultConversationRunSettings, type RunSettings } from '../../../features/enterprise/run-settings'
import { generalAssistant } from '../../../features/enterprise/general-assistant'
import { useTaskModel } from '../../../features/enterprise/use-task-model'
import { useModelPreference } from '../../workspace/model-preference-scope'
import { ChatArrange } from '../arrange/ChatArrange'

export function ScheduledFollowupComposer({ work, workspace, resultFiles, rerunDisabled, followupPermission }: {
  followupPermission?: 'workspace-edit' | 'full-local'
  rerunDisabled?: boolean
  work: WorkItem; workspace: EnterpriseWorkspace; resultFiles: NonNullable<ComponentProps<typeof ChatArrange>['resultFiles']>
}) {
  return <ResultFollowupComposer work={work} workspace={workspace} resultFiles={resultFiles} followup={{ scheduled: true, rerunDisabled, filePermission: followupPermission }}
    onSubmit={(employeeId, text, options) => workspace.startConversation(employeeId, text, {
      ...options, scheduledSourceTaskId: work.id,
    })} />
}

type FollowupOptions = {
  modelId: string; knowledge: RunSettings['knowledge']; permissions: RunSettings['permissions'];
  attachmentSessionId?: string; attachmentRefs: Array<{ attachmentId: string; sha256: string }>;
}

export function ResultFollowupComposer({ work, workspace, resultFiles, followup, disabled, onSubmit }: {
  work: WorkItem; workspace: EnterpriseWorkspace; resultFiles: NonNullable<ComponentProps<typeof ChatArrange>['resultFiles']>;
  followup?: ComponentProps<typeof ChatArrange>['followup']; disabled?: boolean;
  onSubmit: (employeeId: string, text: string, options: FollowupOptions) => Promise<boolean>;
}) {
  const employees = workspace.myEmployees.filter(item => item.availability !== 'unavailable')
  const assistant = generalAssistant(employees)
  const chatEmployees = [assistant, ...employees].filter(item => item.allowedModels.length)
  const [selectedEmployeeId, setEmployeeId] = useState<string>()
  const [turn, setTurn] = useState(0)
  const employee = chatEmployees.find(item => item.id === (selectedEmployeeId ?? work.currentEmployeeId))
    ?? chatEmployees[0] ?? assistant
  const [settings, setSettings] = useState(() => defaultConversationRunSettings('workspace-edit'))
  const { defaultModelId } = useModelPreference()
  const taskModel = useTaskModel(employee.id, employee.allowedModels, defaultModelId)
  const changeSettings = ({ modelId, knowledge }: Partial<RunSettings>) => {
    if (modelId !== undefined) taskModel.select(modelId)
    if (knowledge) setSettings(current => ({ ...current, knowledge }))
  }
  return <ChatArrange key={turn} employees={chatEmployees} busy={workspace.busy || Boolean(disabled)} employeeId={employee.id}
    onEmployeeChange={setEmployeeId} models={employee.allowedModels} settings={{ ...settings, modelId: taskModel.modelId }}
    onSettingsChange={changeSettings} onChooseFolder={workspace.chooseFolder} attachmentBindingKey={workspace.attachmentScopeKey}
    resultFiles={resultFiles} followup={followup} onStart={async (employeeId, text, attachments, session) => {
      const accepted = await onSubmit(employeeId, text, {
        permissions: settings.permissions, modelId: taskModel.modelId, knowledge: settings.knowledge,
        ...(attachments.length && session ? { attachmentSessionId: session.sessionId } : {}),
        attachmentRefs: attachments.map(({ attachmentId, sha256 }) => ({ attachmentId, sha256 })),
      })
      if (accepted) {
        taskModel.commit()
        // A new composer releases the old import session and all per-message selections.
        if (!followup?.scheduled) setTurn(current => current + 1)
      }
      return accepted
    }} />
}
