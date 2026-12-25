/**
 * 客户端应用外壳：左侧导航 + 顶部 Header + 当前页面。
 *
 * 导航永远在左边、通高，不会因为窗口变窄跑到顶部。右边是内容区，内容区顶部那条
 * 白色 Header（AppTopBar）放置全局操作，同时给 Electron
 * 当窗口拖拽区，并把 Windows 的窗口按钮（titleBarOverlay 画在右上角）让开。
 *
 * 所有页面数据来自 useEnterpriseWorkspace，页面组件不直接调用 window.electronAPI。
 * 路由用受控状态而不是 URL，因为桌面端不需要地址栏，返回行为由 hook 维护的历史栈决定。
 */

import { Command, Globe2, LayoutGrid, LoaderCircle, Moon, Network, RotateCw, ShieldCheck, Sun } from 'lucide-react';
import { useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { MediaPreferenceScopeContext } from '../components/workspace/media-preference-scope';
import { ModelPreferenceProvider, useModelPreference } from '../components/workspace/model-preference-scope';
import { AppSideNav } from '../components/enterprise/AppSideNav';
import { InlineFileApprovals } from '../components/enterprise/InlineFileApproval';
import { BrowserHandoffs } from '../components/enterprise/BrowserWorkspace';
import { ConversationSessionsContext, createConversationSessions } from '../features/enterprise/conversation-sessions';
import { AppTopBar } from '../components/enterprise/AppTopBar';
import { IconHint } from '../components/enterprise/IconHint';
import { CommandPalette } from '../components/enterprise/CommandPalette';
import { NotificationCenter } from '../components/enterprise/NotificationCenter';
import { ProfileSettingsDialog } from '../components/enterprise/ProfileSettingsDialog';
import { UpdateNotice } from '../components/enterprise/UpdateNotice';
import { useClientProfile } from '../features/enterprise/use-client-profile';
import { useRuntimeFeedback } from '../components/feedback/use-runtime-feedback';
import { displayedEnterpriseLogo, displayedUserAvatar } from '../features/enterprise/profile-display';
import { useEnterpriseWorkspace } from '../features/enterprise/useEnterpriseWorkspace';
import { useScriptJobNotices } from '../features/enterprise/use-script-job-notices';
import { ModelCatalogProvider } from '../components/enterprise/ModelCatalogContext';
import { useHomeDraftOwner } from '../features/enterprise/home-draft';
import { ConversationPermissionProvider, useConversationPermissionPreference } from '../features/enterprise/conversation-permission-scope';
import { useEmployeePageScroll } from '../features/enterprise/use-employee-page-scroll';
import { useSkillPageScroll } from '../features/enterprise/use-skill-page-scroll';
import type { EmployeeLoadState, UnsubscribedEmployeeStat } from '../features/enterprise/use-workspace-employees';
import type { AppRoute } from '../features/enterprise/types';
import type { UpdateModel } from '../features/update/use-update';
import type { EmployeeAvatarSource, EmployeeStatus, Subscription } from '../shared/types';
import { employeeModelOptions } from '../shared/model-preferences';
import { WorkHubPage } from './enterprise/WorkHubPage';
import { EmployeeDetailDrawer } from '../components/enterprise/EmployeeDetailDrawer';
import { EmployeesPage } from './enterprise/EmployeesPage';
import { HomePageRedesign as HomePage } from './enterprise/HomePageRedesign';
import { SkillsPage } from './enterprise/SkillsPage';
import { ComputeCenterPage } from './enterprise/ComputeCenterPage';
import { ConnectorsPage } from './enterprise/ConnectorsPage';
import { GENERAL_ASSISTANT_ID } from '../features/enterprise/general-assistant';
import { withComposerConnector } from '../features/enterprise/composer-connectors';
import { OrganizationPage } from './enterprise/OrganizationPage';
import { KnowledgePage } from './enterprise/knowledge/KnowledgePage';
import { ScheduledTasksPage } from './enterprise/ScheduledTasksPage';
import '../styles/enterprise.css';
import '../styles/notifications.css';
import '../styles/updates.css';
import '../styles/arrange.css';
import '../styles/compute-center.css';
import '../styles/employees.css';
import '../styles/employee-detail.css';
import '../styles/scheduled-tasks.css';

interface Props {
  update?: UpdateModel;
  userId: string;
  userName: string;
  enterpriseId: string;
  enterpriseName: string;
  userAvatar?: EmployeeAvatarSource | null;
  instances: Subscription[];
  employeeStatuses: EmployeeStatus[];
  employeeLoad?: EmployeeLoadState;
  employeeStatusLoad?: EmployeeLoadState;
  unsubscribedEmployees?: UnsubscribedEmployeeStat;
  onLogout: () => void | Promise<void>;
  /** 企业管理员才看到技能审核与伙伴权限入口。平台接口未开放，暂按 false。 */
  canManage?: boolean;
}

export function ClientAppPage(props: Props) {
  const scope = useMemo(() => ({ enterpriseId: props.enterpriseId, memberId: props.userId }), [props.enterpriseId, props.userId]);
  return <MediaPreferenceScopeContext.Provider key={JSON.stringify([props.enterpriseId, props.userId])} value={scope}>
    <ModelPreferenceProvider scope={scope}>
      <ConversationPermissionProvider scope={scope}>
        <ClientAppContent {...props} />
      </ConversationPermissionProvider>
    </ModelPreferenceProvider>
  </MediaPreferenceScopeContext.Provider>;
}

function ClientAppContent({ update, userId, userName, enterpriseId, enterpriseName, userAvatar: initialUserAvatar, instances, employeeStatuses, employeeLoad, employeeStatusLoad, unsubscribedEmployees, onLogout, canManage = false }: Props) {
  useRuntimeFeedback(userId, enterpriseId);
  const { defaultModelId } = useModelPreference();
  const { preset: defaultConversationPermission } = useConversationPermissionPreference();
  const workspace = useEnterpriseWorkspace({ userId, userName, enterpriseId, enterpriseName, instances, employeeStatuses, defaultModelId, defaultConversationPermission });
  const homeDraft = useHomeDraftOwner();
  const [conversationSessions] = useState(() => createConversationSessions(sessionId => {
    void window.electronAPI.cancelAttachmentImport({ sessionId }).catch(() => undefined);
  }));
  useEffect(() => conversationSessions.retainOwner(), [conversationSessions]);
  const previousWorkIds = useRef(new Set<string>());
  useEffect(() => {
    const currentIds = new Set(workspace.works.map(work => work.id));
    for (const id of previousWorkIds.current) if (!currentIds.has(id)) conversationSessions.remove(id);
    previousWorkIds.current = currentIds;
  }, [workspace.works, conversationSessions]);
  const profileWorkspace = useClientProfile();
  const { route, overview } = workspace;
  const pendingFileApproval = useContext(InlineFileApprovals)?.requests[0];
  const pendingBrowserHandoff = useContext(BrowserHandoffs)?.requests[0];
  const contentRoute = workspace.employeeBackgroundRoute;
  const contentWorkspace = route.name === 'employee' ? { ...workspace, route: contentRoute } : workspace;
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [dismissedHandoff, setDismissedHandoff] = useState<string>();
  const handoffElsewhere = pendingBrowserHandoff && pendingBrowserHandoff.requestId !== dismissedHandoff &&
    (settingsOpen || route.name !== 'work' || route.workId !== pendingBrowserHandoff.taskId);
  useEffect(() => {
    if (!handoffElsewhere || !pendingBrowserHandoff) return;
    const timer = window.setTimeout(() => setDismissedHandoff(pendingBrowserHandoff.requestId), 9000);
    return () => window.clearTimeout(timer);
  }, [handoffElsewhere, pendingBrowserHandoff?.requestId]);
  const [settingsSidebarCollapsed, setSettingsSidebarCollapsed] = useState(false);
  const [updateOpen, setUpdateOpen] = useState(false);
  const profile = profileWorkspace.profile;
  const userAvatar = displayedUserAvatar(profile, initialUserAvatar ?? null, userName);
  const displayUserName = profileWorkspace.account?.name || profileWorkspace.account?.email || profile?.user.name || userName;
  const displayEnterpriseName = profile ? profile.enterprise?.name || overview.name : overview.name;
  const displayEnterpriseLogo = displayedEnterpriseLogo(profile, overview.logo);
  const isHome = contentRoute.name === 'home';
  const scroll = useRef<HTMLDivElement | null>(null);
  const [commandOpen, setCommandOpen] = useState(false);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(() => {
    try { return window.localStorage.getItem('sep.sidebar.collapsed') !== 'false'; } catch { return true; }
  });
  useEffect(() => {
    try { window.localStorage.setItem('sep.sidebar.collapsed', String(sidebarCollapsed)); } catch { /* 存储不可用时仍允许切换。 */ }
  }, [sidebarCollapsed]);
  const [darkMode, setDarkMode] = useState(() => {
    try { return window.localStorage.getItem('sep.theme') === 'dark'; } catch { return false; }
  });

  useEffect(() => {
    try { window.localStorage.setItem('sep.theme', darkMode ? 'dark' : 'light'); } catch { /* 无痕模式不阻断主题切换。 */ }
  }, [darkMode]);

  useEffect(() => {
    void window.electronAPI.setWindowTheme(darkMode ? 'dark' : 'light');
  }, [darkMode]);
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        setCommandOpen(true);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  const employeePageReady = !employeeLoad?.loading && !workspace.skillsLoading
    && (workspace.employeePageState.scope !== 'all' || workspace.organizationStatus !== 'loading');
  useEmployeePageScroll(scroll, contentRoute, workspace.employeePageState, workspace.updateEmployeePageState, employeePageReady);
  useSkillPageScroll(scroll, contentRoute, workspace.skillPageState, workspace.updateSkillPageState, !workspace.skillsLoading || workspace.skills.length > 0);
  const visibleSidebarCollapsed = settingsOpen ? settingsSidebarCollapsed : sidebarCollapsed;
  const previousRoute = useRef(route);
  useLayoutEffect(() => {
    const previous = previousRoute.current;
    previousRoute.current = route;
    if (route.name !== 'employee' || previous.name !== 'skills' || !previous.skillId || previous.returnTo?.name !== 'employee' || previous.returnTo.employeeId !== route.employeeId) return;
    const frame = requestAnimationFrame(() => document.getElementById(`employee-skill-${previous.skillId}`)?.focus({ preventScroll: true }));
    return () => cancelAnimationFrame(frame);
  }, [route]);

  const openWorkspacePage = (next: AppRoute) => {
    setSettingsOpen(false);
    workspace.navigate(next);
  };

  const navigate = workspace.navigate;
  const localWorkNotices = useScriptJobNotices(workspace.attachmentScopeKey, workspace.works,
    !settingsOpen && route.name === 'work' ? route.workId : undefined,
    workId => openWorkspacePage({ name: 'work', workId }));
  useEffect(() => {
    const api = window.electronAPI;
    if (!api?.onWechatShareAvailable || !api.getWechatShareState) return;
    let active = true;
    const off = api.onWechatShareAvailable(() => {
      void api.getWechatShareState({ enterpriseId, memberId: userId }).then(result => {
        if (!active || !result.data) return;
        setSettingsOpen(false);
        if (route.name !== 'home') navigate({ name: 'home' });
      }).catch(() => undefined);
    });
    return () => { active = false; off(); };
  }, [enterpriseId, navigate, route.name, userId]);
  useEffect(() => {
    const api = window.electronAPI;
    if (!api?.onTaskNotificationOpened) return;
    return api.onTaskNotificationOpened(taskId => {
      setSettingsOpen(false);
      navigate({ name: 'work', workId: taskId });
    });
  }, [navigate]);

  const topBar = (
    <AppTopBar
      sidebarCollapsed={visibleSidebarCollapsed}
      onToggleSidebar={() => {
        if (settingsOpen) setSettingsSidebarCollapsed(value => !value);
        else setSidebarCollapsed(value => !value);
      }}
      actions={(
        <div className="ent-top-actions-group">
          {pendingFileApproval && <IconHint label="查看待审批的文件操作" side="bottom"><button type="button" className="ent-btn ghost sm" aria-label="查看待审批的文件操作" onClick={() => openWorkspacePage({ name: 'work', workId: pendingFileApproval.taskId })}><ShieldCheck size={16} aria-hidden />待审批</button></IconHint>}
          {pendingBrowserHandoff && <IconHint label="打开等待人工接管的浏览器" side="bottom">
            <button type="button" className="ent-btn ghost sm" onClick={() => openWorkspacePage({ name: 'work', workId: pendingBrowserHandoff.taskId })}>
              <Globe2 size={16} aria-hidden />浏览器待接管
            </button>
          </IconHint>}
          <div className="ent-view-switch" role="group" aria-label="页面切换">
            <IconHint label="切换到个人工作台" side="bottom"><button type="button" className={contentRoute.name === 'organization' ? undefined : 'active'} onClick={() => openWorkspacePage({ name: 'home' })} aria-pressed={contentRoute.name !== 'organization'}><LayoutGrid size={14} aria-hidden />个人</button></IconHint>
            <IconHint label="切换到企业组织" side="bottom"><button type="button" className={contentRoute.name === 'organization' ? 'active' : undefined} onClick={() => openWorkspacePage({ name: 'organization' })} aria-pressed={contentRoute.name === 'organization'}><Network size={14} aria-hidden />企业</button></IconHint>
          </div>
          <IconHint label="打开命令入口（⌘K / Ctrl+K）" side="bottom"><button type="button" className="ent-top-command" onClick={() => setCommandOpen(true)} aria-label="打开命令入口"><Command size={14} aria-hidden /><span>⌘K</span></button></IconHint>
          <IconHint label={darkMode ? '切换到浅色主题' : '切换到深色主题'} side="bottom"><button type="button" className="ent-top-icon" onClick={() => setDarkMode(value => !value)} aria-label={darkMode ? '切换到浅色主题' : '切换到深色主题'}>{darkMode ? <Sun size={16} aria-hidden /> : <Moon size={16} aria-hidden />}</button></IconHint>
          <NotificationCenter localWorkNotices={localWorkNotices} onOpenAction={async notification => {
            if (notification.category === 'USAGE_ALERT' || notification.type === 'CONTRIBUTION_REWARD_CREDITED') workspace.navigate({ name: 'compute-center' });
            else if (notification.type === 'SKILL_VERSION_UPDATED') workspace.navigate({ name: 'skills' });
            else if (notification.actionUrl) { const result = await window.electronAPI.openNotificationAction(notification.actionUrl); if (!result.success) throw new Error(result.error?.message || '无法打开通知关联页面'); }
          }} />
          {update ? <UpdateNotice update={update} open={updateOpen} onOpenChange={setUpdateOpen} onOpenWorkRecords={() => workspace.navigate({ name: 'records' })} /> : null}
        </div>
      )}
    />
  );

  return (
    <div className={`ent-shell${darkMode ? ' dark' : ''}${visibleSidebarCollapsed ? ' sidebar-collapsed' : ''}${settingsOpen ? ' ent-shell-settings' : ''}${['arrange', 'records', 'work'].includes(contentRoute.name) ? ' ent-work-shell' : ''}`} data-theme={darkMode ? 'dark' : 'light'}>
      {handoffElsewhere && <div role="status" className="ent-browser-handoff-notice">
        <button type="button" className="ent-btn sm" onClick={() => openWorkspacePage({ name: 'work', workId: pendingBrowserHandoff.taskId })}>
          <Globe2 size={16} aria-hidden />浏览器等待登录或验证，返回对话
        </button>
      </div>}
      <AppSideNav
        enterpriseName={displayEnterpriseName}
        enterpriseMark={displayEnterpriseName.slice(0, 1) || overview.mark}
        enterpriseLogo={displayEnterpriseLogo}
        current={contentRoute.name}
        needsMeCount={overview.needsMeCount}
        canManage={canManage}
        userName={displayUserName}
        userAvatar={userAvatar}
        collapsed={visibleSidebarCollapsed}
        onNavigate={workspace.navigate}
        onOpenSettings={() => { setSettingsSidebarCollapsed(false); setSettingsOpen(true); }}
        onLogout={() => { void onLogout(); }}
      />
      <div className="ent-shell-main">
        {topBar}
        <EmployeeLoadNotice state={employeeLoad} loadingLabel="正在加载伙伴列表" retryLabel="重试加载伙伴列表" />
        <EmployeeLoadNotice state={employeeStatusLoad} loadingLabel="正在加载伙伴状态" retryLabel="重试加载伙伴状态" />
        <div
          className={`ent-scroll${contentRoute.name === 'organization' ? ' ent-scroll-no-overflow' : ''}${contentRoute.name === 'skills' ? ' ent-scroll-skills' : ''}${isHome ? ' ent-scroll-home' : ''}${['arrange', 'records', 'work'].includes(contentRoute.name) ? ' ent-scroll-work' : ''}`}
          ref={scroll}
        >
          <ConversationSessionsContext.Provider value={conversationSessions}>
            <ModelCatalogProvider models={contentWorkspace.modelCatalog} error={contentWorkspace.modelCatalogLoad?.error} retry={contentWorkspace.modelCatalogLoad?.retry}>
              <PageBody workspace={contentWorkspace} userName={displayUserName} employeeLoad={employeeLoad} employeeStatusLoad={employeeStatusLoad} unsubscribedEmployees={unsubscribedEmployees} draft={homeDraft} isEnterpriseAdmin={canManage} />
            </ModelCatalogProvider>
          </ConversationSessionsContext.Provider>
        </div>
        {!settingsOpen && route.name === 'employee' ? <EmployeeDetailDrawer key={route.employeeId} workspace={workspace} employeeId={route.employeeId} employeeLoad={employeeLoad} employeeStatusLoad={employeeStatusLoad} /> : null}
        {commandOpen ? (
          <CommandPalette
            darkMode={darkMode}
            onClose={() => setCommandOpen(false)}
            onNavigate={openWorkspacePage}
            onToggleTheme={() => setDarkMode(value => !value)}
          />
        ) : null}
      </div>
      {settingsOpen ? (
        <ProfileSettingsDialog
          profile={profile}
          userName={displayUserName}
          onProfile={profileWorkspace.setAccount}
          onLogout={onLogout}
          models={employeeModelOptions(workspace.myEmployees)}
          canManage={canManage}
          uploading={profileWorkspace.uploading}
          error={profileWorkspace.error}
          sidebarCollapsed={settingsSidebarCollapsed}
          onToggleSidebar={() => setSettingsSidebarCollapsed(value => !value)}
          onUploadAvatar={async input => {
            const result = await profileWorkspace.uploadAvatar(input);
            await workspace.refreshOrganization();
            return result;
          }}
          onUploadLogo={async input => {
            const result = await profileWorkspace.uploadLogo(input);
            await workspace.refreshOrganization();
            return result;
          }}
          onRefresh={async () => {
            const result = await profileWorkspace.refresh();
            await workspace.refreshOrganization();
            return result;
          }}
          onClose={() => setSettingsOpen(false)}
        />
      ) : null}
    </div>
  );
}

function EmployeeLoadNotice({ state, loadingLabel, retryLabel }: { state?: EmployeeLoadState; loadingLabel: string; retryLabel: string }) {
  if (state?.error) return (
    <div className="ent-load-bar">
      <button type="button" className="ent-top-icon ent-load-retry" aria-label={retryLabel} title={retryLabel} disabled={state.loading} onClick={state.retry}>
        <RotateCw size={15} aria-hidden />
        <span>{retryLabel}</span>
      </button>
    </div>
  );
  if (!state?.loading) return null;
  return <div className="ent-load-bar" role="status"><LoaderCircle size={14} aria-hidden /><span>{loadingLabel}</span></div>;
}

function PageBody({ workspace, userName, employeeLoad, employeeStatusLoad, unsubscribedEmployees, draft, isEnterpriseAdmin }: { workspace: ReturnType<typeof useEnterpriseWorkspace>; userName: string; employeeLoad?: EmployeeLoadState; employeeStatusLoad?: EmployeeLoadState; unsubscribedEmployees?: UnsubscribedEmployeeStat; draft: ReturnType<typeof useHomeDraftOwner>; isEnterpriseAdmin: boolean }) {
  const { route } = workspace;
  switch (route.name) {
    case 'organization':
      return (
        <OrganizationPage
          workspace={{ employees: workspace.organizationEmployees, navigate: workspace.navigate }}
          members={workspace.organizationMembers}
          organizationStatus={workspace.organizationStatus}
          organizationError={workspace.organizationError}
          onRetry={workspace.retryOrganization}
        />
      );
    case 'employees':
      return <EmployeesPage workspace={workspace} state={workspace.employeePageState} onStateChange={workspace.updateEmployeePageState} employeeLoad={employeeLoad} employeeStatusLoad={employeeStatusLoad} />;
    case 'arrange':
    case 'records':
    case 'work':
      return <WorkHubPage key={workspace.attachmentScopeKey} workspace={workspace} />;
    case 'scheduled':
      return <ScheduledTasksPage workspace={workspace} scopeKey={workspace.attachmentScopeKey} />;
    case 'skills':
      return <SkillsPage workspace={workspace} skillId={route.skillId} employeeFilterId={route.employeeFilterId} sourceEmployeeId={route.sourceEmployeeId} returnTo={route.returnTo} />;
    case 'compute-center':
      return <ComputeCenterPage />;
    case 'connectors':
      return <ConnectorsPage key={workspace.attachmentScopeKey} onOpenConversation={workId => workspace.navigate({ name: 'work', workId })} onDouyinStart={prompt => workspace.startConversation(GENERAL_ASSISTANT_ID, withComposerConnector(prompt, 'douyin'))} />;
    case 'knowledge':
      return <KnowledgePage kbId={route.kbId} navigate={workspace.navigate} isEnterpriseAdmin={isEnterpriseAdmin} />;
    default:
      return <HomePage workspace={workspace} userName={userName} employeeLoad={employeeLoad} employeeStatusLoad={employeeStatusLoad} unsubscribedEmployees={unsubscribedEmployees} draft={draft} />;
  }
}
