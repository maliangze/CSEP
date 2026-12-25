import * as Dialog from '@radix-ui/react-dialog'
import { ListChecks, X } from 'lucide-react'
import { useId } from 'react'
import type { PlatformEmployeeCatalogEntry } from '../../../shared/platform-supplement-contracts'
import { EmployeeFace } from '../EmployeeFace'
import '../../../styles/employee-detail.css'

interface Props {
  employee: PlatformEmployeeCatalogEntry | undefined
  companySubscribed: boolean | null
  checkingSubscription: boolean
  onClose: () => void
  onRestoreFocus: () => void
}

export function HomeEmployeeDetailDrawer({ employee, companySubscribed, checkingSubscription, onClose, onRestoreFocus }: Props) {
  const introId = useId()
  const skillsId = useId()
  const status = companySubscribed === true ? '未分配给我' : companySubscribed === false ? '企业未订阅'
    : checkingSubscription ? '正在核对企业订阅…' : '企业订阅状态暂不可用'
  const intro = employee?.description.trim()

  return <Dialog.Root open={Boolean(employee)} onOpenChange={open => { if (!open) onClose() }}>
    <Dialog.Portal>
      <Dialog.Overlay className="ent-catalog-employee-overlay" />
      <Dialog.Content className="ent-employee-drawer ent-catalog-employee-drawer" onCloseAutoFocus={event => {
        event.preventDefault()
        onRestoreFocus()
      }}>
        <div className="ent-employee-drawer-panel">
          <header className="ent-employee-drawer-heading">
            <Dialog.Title>伙伴详情</Dialog.Title>
            <Dialog.Close className="ent-top-icon ent-catalog-employee-close" aria-label="关闭伙伴详情"><X size={18} aria-hidden /></Dialog.Close>
          </header>
          {employee ? <div className="ent-employee-drawer-body" role="region" aria-label="伙伴资料" tabIndex={0}>
            <div className="ent-catalog-employee-detail">
              <div className="ent-catalog-employee-identity">
                <EmployeeFace employee={{ name: employee.name, avatar: employee.avatar ?? null, avatarAsset: employee.avatarAsset }} variant="portrait" size="xl" />
                <div className="ent-catalog-employee-identity-copy">
                  <h3>{employee.name}</h3>
                  {employee.position && employee.position !== employee.name ? <p>{employee.position}</p> : null}
                  <Dialog.Description className="ent-catalog-employee-status">
                    <span className={`ent-chip ${companySubscribed === true ? 'attention' : 'muted'}`}>{status}</span>
                    {companySubscribed === true ? <span>企业已订阅</span> : null}
                  </Dialog.Description>
                </div>
              </div>
              <section aria-labelledby={introId}>
                <h3 id={introId}>伙伴简介</h3>
                <p className={intro ? 'ent-catalog-employee-text' : 'ent-catalog-employee-empty'}>{intro || '暂无伙伴简介。'}</p>
              </section>
              <section aria-labelledby={skillsId}>
                <div className="ent-catalog-employee-section-header">
                  <h3 id={skillsId}>公开技能</h3>
                  {employee.capabilities.length > 0 ? <span>{employee.capabilities.length} 项</span> : null}
                </div>
                {employee.capabilities.length ? <ul className="ent-catalog-employee-skills" role="list">
                  {employee.capabilities.map(skill => <li key={skill.id}>
                    <span className="ent-catalog-employee-skill-icon" aria-hidden="true"><ListChecks size={16} /></span>
                    <div>
                      <h4>{skill.name}</h4>
                      {skill.description.trim() ? <p className="ent-catalog-employee-text">{skill.description}</p> : null}
                    </div>
                  </li>)}
                </ul> : <p className="ent-catalog-employee-empty">暂无公开技能信息。</p>}
              </section>
            </div>
          </div> : null}
        </div>
      </Dialog.Content>
    </Dialog.Portal>
  </Dialog.Root>
}
