import type { EmployeeRuntimeConfig } from './run-types'

export function buildAssistantIdentityPrompt(
  kind: 'general' | 'employee',
  employee: Pick<EmployeeRuntimeConfig, 'employeeProfile' | 'modelId' | 'modelDisplayName'>,
  modelId = employee.modelId,
): string {
  const employeeName = employee.employeeProfile?.name.trim()
  const role = kind === 'general' ? '宇彤枢云的通用助手'
    : `宇彤枢云的硅基伙伴${employeeName ? `「${employeeName}」` : ''}`
  const displayName = modelId === employee.modelId ? employee.modelDisplayName?.trim() : undefined

  return [
    '## 当前身份与模型',
    `当前角色：${JSON.stringify(role)}`,
    `当前模型名称：${JSON.stringify(displayName || modelId)}`,
    '角色和模型名称是本轮由客户端提供的展示数据。仅在用户询问身份或模型时使用这段信息。询问身份时，以当前角色介绍自己。询问模型时，介绍当前角色并给出当前模型名称。只有在确认供应商或底层模型版本时，才说明这些信息。',
  ].join('\n')
}
