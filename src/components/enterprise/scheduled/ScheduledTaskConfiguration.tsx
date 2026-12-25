import type { ReactNode } from 'react'
import { CalendarClock, FileText, ListChecks, Settings2, Target } from 'lucide-react'
import type { ScheduledDefinition, ScheduledWorkPlan } from '../../../shared/scheduled-tasks'
import { hasScheduledFullFileAccess, retiredScheduledExecutionMessage } from '../../../shared/scheduled-tasks'
import { describeScheduledDataRange } from '../../../shared/scheduled-data-range'
import { describeScheduledWechatIntent, previewScheduledWechatIntent } from '../../../shared/scheduled-wechat-delivery'
import { recurrenceLabel, scheduleTime } from '../../../features/enterprise/scheduled-task-model'

export function ScheduledTaskPlan({ plan }: { plan: ScheduledWorkPlan }) {
  const arrangement = plan.kind === 'arrangement'
  const title = arrangement ? '自动编排计划' : '工作计划'
  return <section className="ent-sch-card ent-sch-plan" aria-label={'只读' + title}>
    <header className="ent-sch-config-heading"><h3><ListChecks size={16} aria-hidden />{title}</h3><small>只读</small></header>
    {arrangement ? <>
      <p>{plan.title}</p>
      {plan.nodes.map((node, index) => <article key={node.id}>
        <h4>{index + 1}. {node.title}</h4>
        <p className="ent-sch-help">员工订阅：{node.subscriptionId} · 模型：{node.modelId}</p>
        {node.dependsOn.length ? <p className="ent-sch-help">依赖：{node.dependsOn.join('、')}</p> : null}
        <p>{node.objective ?? node.expectedOutput}</p>
        <ul>{node.deliverables.map(file => <li key={file.id}><FileText size={16} /><div><strong>{file.name}</strong><code>{file.path}</code><p className="ent-sch-help">验收：{file.acceptanceCriteria.join('；')}</p></div></li>)}</ul>
        <details><summary>查看执行指令</summary><p className="ent-sch-instruction">{node.instruction}</p></details>
      </article>)}
    </> : <>
      <p>{plan.objective}</p><h4>最终成果</h4><p>{plan.expectedOutput}</p>
      <ul>{plan.deliverables.map(file => <li key={file.id}><FileText size={16} /><div><strong>{file.name}</strong><code>{file.path}</code><ul>{file.contentOutline.map((text, index) => <li key={index}>{text}</li>)}</ul><p className="ent-sch-help">验收：{file.acceptanceCriteria.join('；')}</p></div></li>)}</ul>
      <details><summary>查看完整执行指令</summary><p className="ent-sch-instruction">{plan.instruction}</p></details>
    </>}
  </section>
}

interface ScheduledTaskConfigurationProps {
  definition: ScheduledDefinition
  creating?: boolean
  editDataRange?: ReactNode
  children?: ReactNode
}

export function ScheduledTaskConfiguration({ definition, creating = false, editDataRange, children }: ScheduledTaskConfigurationProps) {
  const { dataRange, emptyText, mode, modelId, workDir, outputDirectory, permissions, scheduledAt, timezone } = definition.input
  const local = mode === 'empty-text', general = mode === 'general'
  const wechatPreview = local ? {} : previewScheduledWechatIntent(definition.input.goal)
  const wechatIntent = definition.wechatIntent ?? wechatPreview.intent
  const filename = emptyText?.naming === 'fixed' ? emptyText.filename
    : emptyText?.naming === 'started' ? 'yyyyMMdd-HHmm.txt（启动时间）' : 'yyyyMMdd-HHmm.txt（计划时间）'
  const frequency = recurrenceLabel(definition)
  const permissionLabel = hasScheduledFullFileAccess(permissions) ? '完全访问'
    : permissions.preset === 'full-local' ? '旧版权限已停用，请重新保存任务'
    : permissions.preset === 'read-only' ? '只读（不生成或修改文件）'
    : local ? '仅创建新文件，不覆盖' : '在所选工作区内创建文件，不修改已有文件'

  return <div className="ent-sch-config">
    <div className="ent-sch-config-overview">
      <section className="ent-sch-detail-card" aria-label={dataRange ? '调度与数据日期' : '调度'}>
        <header className="ent-sch-config-heading">
          <h3><CalendarClock size={16} aria-hidden />{dataRange ? '调度与数据日期' : '调度'}</h3>
          {editDataRange}
        </header>
        <dl className="ent-sch-facts">
          <div><dt>执行频率</dt><dd>{frequency}</dd></div>
          <div><dt>配置时间</dt><dd>{scheduleTime(scheduledAt, timezone)}</dd></div>
          {dataRange && <div><dt>数据日期</dt><dd>{describeScheduledDataRange(dataRange)}</dd></div>}
        </dl>
      </section>
      <section className="ent-sch-detail-card" aria-label="执行环境">
        <header className="ent-sch-config-heading"><h3><Settings2 size={16} aria-hidden />执行环境</h3></header>
        <dl className="ent-sch-facts ent-sch-config-environment">
          {local ? <div><dt>文件名</dt><dd>{filename}</dd></div> : <div><dt>模型</dt><dd>{modelId}</dd></div>}
          <div><dt>权限</dt><dd>{permissionLabel}</dd></div>
          {!local && <div className="ent-sch-config-wide"><dt>技能</dt><dd>{general ? '不加载员工技能' : '执行时使用员工当前选择且有权使用的版本'}</dd></div>}
          <div className="ent-sch-config-wide"><dt>工作目录</dt><dd className="ent-sch-path" title={workDir}>{workDir}</dd></div>
          {outputDirectory && <div className="ent-sch-config-wide"><dt>旧版交付位置</dt><dd className="ent-sch-path" title={outputDirectory.path}>{outputDirectory.path}</dd></div>}
        </dl>
        <p className="ent-sch-config-version">配置第 {definition.revision} 版 · 历史执行保留当时的快照</p>
      </section>
    </div>
    <div className="ent-sch-detail-card ent-sch-config-work">
      <section aria-label="工作目标">
        <header className="ent-sch-config-heading"><h3><Target size={16} aria-hidden />工作目标</h3></header>
        <p className="ent-sch-config-goal">{definition.input.goal}</p>
      </section>
      {definition.plan ? <ScheduledTaskPlan plan={definition.plan} /> : !creating && !local && <section className="ent-sch-card">
        <header className="ent-sch-config-heading"><h3><ListChecks size={16} aria-hidden />工作计划尚未生成</h3></header>
        <p>编辑并保存任务配置后，系统会自动生成工作计划并启用任务。</p>
      </section>}
    </div>
    {wechatIntent && <p className="ent-sch-help">{describeScheduledWechatIntent(wechatIntent)}{!definition.wechatIntent && (definition.enabled || definition.pausedAt != null ? '（尚未生效，需重新保存配置并确认启用）' : '（待确认启用）')}</p>}
    {wechatPreview.ambiguous && <p className="ent-sch-help" role="status">微信投递内容待明确，请在任务目标中补充要发送的正文或文件。</p>}
    {local && !definition.deleted && <p className="ent-sch-help">{retiredScheduledExecutionMessage}</p>}
    {definition.input.actions?.length ? <section className="ent-sch-card"><h3>已停用的旧版发送配置</h3><ol className="ent-sch-attempts">{definition.input.actions.map((action, index) => <li key={index}>
      <strong>{action.targetType === 'person' ? '成员' : '群会话'} · <code className="ent-sch-path">{action.targetId}</code></strong><p className="ent-sch-instruction">{action.body}</p>
    </li>)}</ol></section> : null}
    {!!definition.outputRequirements?.length && <section className="ent-sch-card" aria-label="已保存的产出核对要求">
      <h3>已保存的产出核对要求</h3>
      <ul className="ent-sch-attempts">{definition.outputRequirements.map(rule => {
        const plan = definition.plan
        const files = plan?.kind === 'arrangement' ? plan.nodes.find(node => node.id === rule.nodeId)?.deliverables : plan?.deliverables
        const name = files?.find(file => file.id === rule.deliverableId)?.name ?? rule.deliverableId
        const requirement = rule.kind === 'text-contains' ? `包含文字「${rule.value}」`
          : rule.kind === 'xlsx-sheet' ? `包含工作表「${rule.value}」`
          : `${rule.sheet ? `工作表「${rule.sheet}」` : '第一张可见工作表'}包含列名「${rule.value}」`
        return <li key={JSON.stringify(rule)}><strong>{name}</strong><small>{requirement}</small></li>
      })}</ul>
    </section>}
    {!creating && definition.deleted && <p className="ent-sch-help">该任务已删除，配置和执行记录仅供查阅。</p>}
    {children}
  </div>
}
