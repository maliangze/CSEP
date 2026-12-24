import { useArrangementPlans } from './use-arrangement-plans';
import { useSkillLibrary, type SkillLibraryWorkspace } from './use-skill-library';
import { needsSkillLibrary } from './skill-load-state';
import { subscriptionAvailability } from './employee-view-model';
import { createEmployeePageState, employeeBackgroundRoute, enterEmployeePage, readEmployeeView, saveEmployeeView, type EmployeePageState } from './employee-page-state';
import { createSkillPageState, enterSkillPage, createSkillLeaveRegistry, type SkillPageState } from './skill-page-state';
import { conversationDocument, defaultConversationRunSettings, CONVERSATION_FULL_FILE_ACCESS_CONFIRMATION } from './run-settings';
import { hasConversationInput } from './conversation-input';
import { resolveTaskModel } from '../../shared/model-preferences';
import { generalAssistant, GENERAL_ASSISTANT_ID } from './general-assistant';
import { useOperationFeedback } from '../../components/feedback/use-operation-feedback';
import { feedbackMessage, operationFailure, responseError, UserFeedbackError, type FeedbackOperation } from '../../shared/arrangement-feedback';
import { useFeedback } from '../../components/feedback/FeedbackProvider';
/**
 * 把平台数据与本地状态聚合成业务域模型。
 *
 * 数据来源分三类：
 * 1. 真实 IPC —— 订阅目录、本地工作、工作事件。
 * 2. 本地设置 —— 本机操作权限、个人技能版本、当前活跃员工。
 * 3. 占位数据 —— 见 placeholder.ts，平台接口补齐后逐项替换。
 *
 * 页面组件只消费这里返回的对象，不直接调用 window.electronAPI。
 */

import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { usePlanningSession } from './auto-planning-scope';
import { mergePlanningRecords } from './planning-records';
import type { ArrangementDraftDocument, ArrangementPermissionPreset, ArrangementPlanSnapshot, ClientTask, ClientTaskMessage, EmployeeAvatarSource, EmployeeStatus, Subscription } from '../../shared/types';
import { summarizeScriptJobs } from '../../shared/script-jobs';
import { useWorkScriptJobs } from './use-work-script-jobs';
import {
  WORK_TEMPLATES,
  defaultPermissions,
} from './placeholder';
import type {
  AppRoute,
  EnterpriseOverview,
  OperationPermission,
  OperationPermissionId,
  SavedWorkFlow,
  SiliconEmployee,
  WorkActivity,
  WorkDraftStep,
  WorkItem,
  WorkTemplate,
} from './types';
import { upgradeDraftSteps, validateGraph } from './work-graph';
import { buildWorkItem, completedStepCount, getArrangementDisplayEvents } from './work-mapping';
import { applyRuntimeEvent, runtimeKey } from '../../shared/work-activity';
import { RunResponseBuffer } from '../../shared/run-response';
import type { EnterpriseOrganization } from '../../shared/platform-supplement-contracts';
import { mapEnterpriseOrganization, mapOrganizationEmployees } from './organization-mapping';
import type { OrganizationCarbonEmployee } from './organization-model';
import { TaskReadCache, mergeInitialTaskQuery, mergeTaskList, mergeTaskUpdate } from './task-read-cache';
import type { AttachmentRef, AttachmentView, DraftAttachmentCandidate } from '../../shared/attachment-contracts';
import type { KnowledgeSelection } from '../../shared/knowledge-selection';
import type { ModelCatalogEntry } from '../../shared/model-catalog-contracts';

interface ConversationConfigurationChange {
  employee?: string;
  model?: string;
  tail: Promise<{ success: boolean; plan?: ArrangementPlanSnapshot }>;
}

/**
 * 谁被一项正在跑的工作占着 —— 处在其中的员工不算「空闲」。
 *
 * 判定口径是「他名下有一项工作正在跑」，不是「他是当前负责人」：一项流程工作跑起来之后，
 * 参与其中的同事都在这项工作里，只认当前那一位会让其余人显示成空闲。
 *
 * 「等你拍板」和「中断了」不算：那些工作已经不在推进了，这位员工现在确实能接新活。
 * 这两件事由员工卡上状态旁边的小图标、顶栏铃铛和工作记录来说。
 */
function busyEmployeeIds(works: WorkItem[]): Set<string> {
  const busy = new Set<string>();
    works.filter(work => work.isActive === true).forEach(work => {
    busy.add(work.currentEmployeeId);
    work.participants.forEach(id => busy.add(id));
    work.steps.forEach(step => busy.add(step.employeeId));
  });
  return busy;
}

/** 「安排工作」页提交的内容。 */
export interface ArrangeWorkDraft {
  knowledge?: KnowledgeSelection;
  modelId?: string;
  permissions?: ArrangementDraftDocument['permissions'];
  title: string;
  goal: string;
  templateId?: string;
  workDir: string;
  steps: WorkDraftStep[];
  /** 用户已确认可以交给员工的资料说明。 */
  confirmedInputs: string[];
  /** 整个工作共享的技能。这一版只跟着工作一起记住，不下发给员工。 */
  sharedSkillIds: string[];
  attachmentSessionId?: string;
  attachmentCandidates?: DraftAttachmentCandidate[];
  mustUseAttachments?: boolean;
}

/** 从模板或已保存的常用工作带到安排工作页的初始内容。 */
export interface ArrangeSeed {
  goal: string;
  steps: WorkDraftStep[];
  /** 从已保存的常用工作带回时有值，用来预填工作名称。 */
  title?: string;
  confirmedInputs?: string[];
  sharedSkillIds?: string[];
}

/**
 * 开一段对话式工作时的可选设置。
 * workDir 会真的传给主进程；skillIds 这一版只记在界面上，
 * 技能还没有下发通道，所以页面必须写清它现在生效到哪一层。
 */
export interface ConversationOptions {
  scheduledSourceTaskId?: string;
  knowledge?: KnowledgeSelection;
  modelId?: string;
  permissions?: ArrangementDraftDocument['permissions'];
  workDir?: string;
  skillIds?: string[];
  attachmentSessionId?: string;
  attachmentRefs?: AttachmentRef[];
}

/**
 * 常用工作存在浏览器本地，按企业隔离。
 * 平台还没有「个人流程模板」接口，先落本地；接口补齐后换成远端读写即可，
 * 页面消费的是 workspace.savedFlows，不需要跟着改。
 */
const savedFlowsKey = (enterpriseId: string) => `sep.savedFlows.${enterpriseId}`;

function readSavedFlows(enterpriseId: string): SavedWorkFlow[] {
  try {
    const raw = window.localStorage.getItem(savedFlowsKey(enterpriseId));
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((item): item is SavedWorkFlow =>
        Boolean(item) && typeof item === 'object'
        && typeof (item as SavedWorkFlow).id === 'string'
        && typeof (item as SavedWorkFlow).name === 'string'
        && Array.isArray((item as SavedWorkFlow).steps))
      // v1 存的是线性链，升级成依赖图并补上画布坐标，否则旧记录进画布会没有连线。
      .map(item => ({ ...item, version: 2 as const, steps: upgradeDraftSteps(item.steps) }));
  } catch {
    // 本地数据坏了不能拖垮首页，按「没有保存过」处理。
    return [];
  }
}

function departmentName(value: unknown): string | null {
  if (typeof value === 'string') return value;
  if (value && typeof value === 'object' && 'name' in value && typeof value.name === 'string') return value.name;
  return null;
}

interface Options {
  userId: string;
  userName: string;
  enterpriseId: string;
  enterpriseName: string;
  instances: Subscription[];
  employeeStatuses: EmployeeStatus[];
  defaultModelId: string;
  defaultConversationPermission?: ArrangementPermissionPreset;
}

/**
 * 「已查阅」记账，按企业隔离存在本机。
 *
 * 首页员工卡上那个「某项工作做完了，请查阅」的气泡要在用户看过之后消失，
 * 而平台没有「已读」这种字段，所以本机记下 workId → 当时的更新时间：
 * 记的是时间而不是布尔值，工作完成之后又有新进展时会再提醒一次。
 */
const reviewedKey = (enterpriseId: string) => `sep.reviewed.${enterpriseId}`;

function readReviewed(enterpriseId: string): Record<string, number> {
  try {
    const raw = window.localStorage.getItem(reviewedKey(enterpriseId));
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: Record<string, number> = {};
    for (const [id, at] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof at === 'number' && Number.isFinite(at)) out[id] = at;
    }
    return out;
  } catch {
    // 本地数据坏了不能拖垮首页，按「什么都没看过」处理：最坏情况是多提醒一次。
    return {};
  }
}

export interface EnterpriseWorkspace extends SkillLibraryWorkspace {
  planningController?: import('./auto-planning-controller').AutoPlanningController;
  attachmentScopeKey: string;
  /** SEP model names and billing labels; allowedModels remains the authorization source. */
  modelCatalog?: readonly ModelCatalogEntry[];
  modelCatalogLoad?: { loading: boolean; error: string | null; retry: () => void };
  overview: EnterpriseOverview;
  /** 当前账号的员工订阅，含本机工作与技能信息。 */
  employees: SiliconEmployee[];
  /** 我可以直接安排的员工。 */
  myEmployees: SiliconEmployee[];
  templates: WorkTemplate[];
  /** 用户自己保存的常用工作，和企业预设流程并排出现在首页。 */
  savedFlows: SavedWorkFlow[];
  works: WorkItem[];
  /**
   * 已经做完、但用户还没打开看过的工作。首页员工卡的提醒气泡按它显示。
   * 打开工作详情即视为查阅过，所以这里不需要额外的「标记已读」操作。
   */
  unreviewedWorkIds: ReadonlySet<string>;
  route: AppRoute;
  employeeBackgroundRoute: AppRoute;
  employeePageState: EmployeePageState;
  updateEmployeePageState: (patch: Partial<EmployeePageState>) => void;
  skillPageState: SkillPageState;
  updateSkillPageState: (patch: Partial<SkillPageState>) => void;
  registerSkillLeaveGuard: (guard: (() => boolean) | null) => () => void;
  /** 是否有可返回的上一页，供顶栏决定是否显示返回按钮。 */
  canGoBack: boolean;
  busy: boolean;
  pendingEmployeeId: (workId: string) => string | undefined;
  isSwitchingModel: (workId: string) => boolean;
  /** 当前登录用户名，页面问候语与「你」的表达都用它。 */
  userName: string;
  /** 带入安排工作页的初始内容，使用后由页面自行清空。 */
  arrangeSeed: ArrangeSeed | null;
  seedArrange: (seed: ArrangeSeed | null) => void;
  navigate: (route: AppRoute) => void;
  /** 更新当前路由的筛选条件，不创建返回历史。 */
  replaceRoute: (route: AppRoute) => void;
  retryWorkTypes: () => void;
  workListLoad: { loading: boolean; error: string | null; retry: () => void };
  goBack: () => void;
  startConversation: (employeeId: string, text: string, options?: ConversationOptions) => Promise<boolean>;
  arrangeWork: (draft: ArrangeWorkDraft) => Promise<boolean>;
  sendMessage: (workId: string, text: string, attachments?: AttachmentView[], attachmentSessionId?: string, knowledge?: KnowledgeSelection, messageId?: string,
    scheduleDraftAction?: import('../../shared/scheduled-creation').ConversationScheduleDraftAction) => Promise<boolean>;
  switchEmployee: (workId: string, employeeId: string) => Promise<void>;
  switchModel: (workId: string, modelId: string) => Promise<void>;
  confirmStep: (workId: string) => Promise<void>;
  stopWork: (workId: string, reason: string) => Promise<boolean>;
  retryWork: (workId: string, nodeId?: string, inputReply?: import('../../shared/arrangement-input').ArrangementInputReply) => Promise<void>;
  rerunWork: (workId: string, inputStrategy?: 'current' | 'snapshot', discussionMessageId?: string) => Promise<void>;
  requestReplacementAccess: (workId: string, nodeId: string, employeeId: string) => Promise<void>;
  renameWork: (workId: string, title?: string) => Promise<boolean>;
  setWorkPinned: (workId: string, pinned: boolean) => Promise<boolean>;
  deleteWork: (workId: string) => Promise<boolean>;
  /** 把当前安排好的工作存成常用工作，返回是否存成功。 */
  saveFlow: (flow: Omit<SavedWorkFlow, 'id' | 'savedAt'>) => boolean;
  deleteSavedFlow: (flowId: string) => void;
  /** 用已保存的常用工作重新安排一次：带着原步骤进安排工作页。 */
  runSavedFlow: (flowId: string) => void;
  setPermission: (employeeId: string, permissionId: OperationPermissionId, enabled: boolean) => void;
  setPermissionScope: (employeeId: string, permissionId: OperationPermissionId, scope: string) => void;
  chooseFolder: (currentPath?: string) => Promise<string | null>;
  organizationMembers: OrganizationCarbonEmployee[];
  organizationEmployees: SiliconEmployee[];
  activeEnterpriseEmployeeIds: ReadonlySet<string> | null;
  organizationStatus: 'loading' | 'ready' | 'empty' | 'error';
  organizationError: string | null;
  /** Current human member's SEP avatar, if the organization endpoint provides it. */
  currentUserAvatar: EmployeeAvatarSource | null;
  /** Reloads the server-owned organization, including current logo/member avatars. */
  refreshOrganization: () => Promise<void>;
  retryOrganization: () => void;

}

export function useEnterpriseWorkspace({ userId, userName, enterpriseId, enterpriseName, instances, employeeStatuses, defaultModelId, defaultConversationPermission }: Options): EnterpriseWorkspace {
  const [tasks, setTasks] = useState<ClientTask[]>([]);
  const scopeKey = JSON.stringify([userId, enterpriseId]);
  const planningController = usePlanningSession({ memberId: userId, enterpriseId });
  const planningRecords = useSyncExternalStore(planningController.subscribe, planningController.getRecords, planningController.getRecords);
  const retryWorkListRef = useRef<(() => void) | null>(null);
  const retryWorkList = useCallback(() => retryWorkListRef.current?.(), []);
  const [workListLoadState, setWorkListLoadState] = useState<{ scopeKey: string; loading: boolean; error: string | null }>({
    scopeKey, loading: true, error: null,
  });
  const workListLoad = useMemo(() => workListLoadState.scopeKey === scopeKey
    ? { loading: workListLoadState.loading, error: workListLoadState.error, retry: retryWorkList }
    : { loading: true, error: null, retry: retryWorkList }, [scopeKey, workListLoadState, retryWorkList]);
  const { capture: captureFeedback } = useOperationFeedback(scopeKey);
  const feedback = useFeedback();
  const deletedRecords = useMemo(() => ({ scopeKey, ids: new Set<string>() }), [scopeKey]);
  const deletedTaskIds = deletedRecords.ids;
  const scopedTasks = useMemo(() => tasks.filter(task => task.ownerId === userId && task.ownerEnterpriseId === enterpriseId), [tasks, userId, enterpriseId]);
  const arrangement = useArrangementPlans(scopedTasks, scopeKey);
  const { recordEvent: recordArrangementEvent } = arrangement;
  const [route, setRoute] = useState<AppRoute>({ name: 'home' });
  const [history, setHistory] = useState<AppRoute[]>([]);
  const [skillPageRecord, setSkillPageRecord] = useState(() => ({ scopeKey, state: createSkillPageState() }));
  const skillPageState = skillPageRecord.scopeKey === scopeKey ? skillPageRecord.state : createSkillPageState();
  const updateSkillPageState = useCallback((patch: Partial<SkillPageState>) => {
    setSkillPageRecord(current => ({ scopeKey, state: { ...(current.scopeKey === scopeKey ? current.state : createSkillPageState()), ...patch } }));
  }, [scopeKey]);
  const [skillLeaveRegistry] = useState(createSkillLeaveRegistry);
  const registerSkillLeaveGuard = useCallback((guard: (() => boolean) | null) => skillLeaveRegistry.register(scopeKey, guard), [skillLeaveRegistry, scopeKey]);
  const [employeePageState, setEmployeePageState] = useState(() => createEmployeePageState(readEmployeeView(scopeKey)));
  const updateEmployeePageState = useCallback((patch: Partial<EmployeePageState>) => {
    setEmployeePageState(current => ({ ...current, ...patch }));
    if (patch.view) saveEmployeeView(scopeKey, patch.view);
  }, [scopeKey]);
  const [busy, setBusy] = useState(false);
  const configurationChangesInFlight = useRef(new Map<string, ConversationConfigurationChange>());
  const [configurationChanges, setConfigurationChanges] = useState<ReadonlyMap<string, ConversationConfigurationChange>>(() => new Map());
  const pendingEmployeeId = (workId: string) => configurationChanges.get(JSON.stringify([scopeKey, workId]))?.employee;
  const isSwitchingModel = (workId: string) => !!configurationChanges.get(JSON.stringify([scopeKey, workId]))?.model;
  const [organizationData, setOrganizationData] = useState<EnterpriseOrganization | null>(null);
  const [organizationMembers, setOrganizationMembers] = useState<OrganizationCarbonEmployee[]>([]);
  const [organizationStatus, setOrganizationStatus] = useState<'loading' | 'ready' | 'empty' | 'error'>('loading');
  const [organizationError, setOrganizationError] = useState<string | null>(null);
  const organizationRequestRef = useRef(0);
  const [modelCatalogState, setModelCatalogState] = useState<{ scopeKey: string; models: ModelCatalogEntry[]; loading: boolean; error: string | null }>({
    scopeKey, models: [], loading: true, error: null,
  });
  const modelCatalogRequestRef = useRef(0);
  const skillLibrary = useSkillLibrary(scopeKey, needsSkillLibrary(route));
  const { skills } = skillLibrary;
  const [permissionOverrides, setPermissionOverrides] = useState<Record<string, OperationPermission[]>>({});
  const [activeEmployeeByWork, setActiveEmployeeByWork] = useState<Record<string, string>>({});
  const [arrangeSeed, setArrangeSeed] = useState<ArrangeSeed | null>(null);
  const [savedFlows, setSavedFlows] = useState<SavedWorkFlow[]>(() => readSavedFlows(enterpriseId));
  const [reviewedAt, setReviewedAt] = useState<Record<string, number>>(() => readReviewed(enterpriseId));
  const streamingText = useRef(new RunResponseBuffer());
  const runtimeActivities = useRef(new Map<string, WorkActivity[]>());
  const latestRunByTask = useRef(new Map<string, string>());
  const messagesByTask = useRef(new Map<string, ClientTaskMessage[]>());
  const taskTypeCache = useRef<TaskReadCache | null>(null);
  const refreshModelCatalog = useCallback(async (): Promise<void> => {
    const requestId = modelCatalogRequestRef.current + 1;
    modelCatalogRequestRef.current = requestId;
    setModelCatalogState(current => ({
      scopeKey,
      models: current.scopeKey === scopeKey ? current.models : [],
      loading: true,
      error: null,
    }));
    try {
      const result = await window.electronAPI.getEnabledModels();
      if (requestId !== modelCatalogRequestRef.current) return;
      if (!result.success || !result.data) {
        setModelCatalogState(current => ({ ...current, loading: false, error: result.error?.message ?? '模型计费信息加载失败' }));
        return;
      }
      setModelCatalogState({ scopeKey, models: result.data, loading: false, error: null });
    } catch (error) {
      if (requestId !== modelCatalogRequestRef.current) return;
      setModelCatalogState(current => ({ ...current, loading: false, error: error instanceof Error ? error.message : '模型计费信息加载失败' }));
    }
  }, [scopeKey]);

  useEffect(() => {
    void refreshModelCatalog();
    const onFocus = () => { void refreshModelCatalog(); };
    window.addEventListener('focus', onFocus);
    return () => {
      window.removeEventListener('focus', onFocus);
      modelCatalogRequestRef.current += 1;
    };
  }, [refreshModelCatalog]);

  const refreshOrganization = useCallback(async (): Promise<void> => {
    const requestId = organizationRequestRef.current + 1;
    organizationRequestRef.current = requestId;
    setOrganizationError(null);
    setOrganizationStatus(enterpriseId ? 'loading' : 'empty');

    if (!enterpriseId) {
      setOrganizationData(null);
      setOrganizationMembers([]);
      return;
    }

    try {
      const result = await window.electronAPI.getEnterpriseOrganization();
      if (requestId !== organizationRequestRef.current) return;
      if (!result.success || !result.data) {
        setOrganizationStatus('error');
        setOrganizationError(result.error?.message ?? '组织架构加载失败');
        return;
      }

      const mapped = mapEnterpriseOrganization(result.data, userId);
      setOrganizationData(result.data);
      setOrganizationMembers(mapped);
      setOrganizationStatus(mapped.length > 0 ? 'ready' : 'empty');
    } catch (error: unknown) {
      if (requestId !== organizationRequestRef.current) return;
      setOrganizationStatus('error');
      setOrganizationError(error instanceof Error ? error.message : '组织架构加载失败');
    }
  }, [enterpriseId, userId]);

  useEffect(() => {
    void refreshOrganization();
    return () => { organizationRequestRef.current += 1; };
  }, [refreshOrganization]);

  const clearRuntimeState = useCallback((taskId: string): void => {
    for (const key of [...streamingText.current.keys()]) {
      if (key.startsWith(`${taskId}:`)) streamingText.current.delete(key);
    }
    for (const key of [...runtimeActivities.current.keys()]) {
      if (key.startsWith(`${taskId}:`)) runtimeActivities.current.delete(key);
    }
    latestRunByTask.current.delete(taskId);
  }, []);

  // ── 员工 ─────────────────────────────────────────────────────────────
  const myEmployees = useMemo<SiliconEmployee[]>(() => instances.map(instance => {
    const roleName = instance.template.name || '硅基员工';
    const platformStatus = employeeStatuses.find(item => item.employeeId === instance.employeeId)?.status;
    const permissions = permissionOverrides[instance.subscriptionId] ?? defaultPermissions();
    const availability = subscriptionAvailability(instance.status, platformStatus);
    return {
      id: instance.subscriptionId,
      name: instance.name,
      avatar: instance.template.avatar,
      avatarAsset: instance.template.avatarAsset ?? null,
      mark: instance.name.slice(0, 1),
      roleName,
      department: departmentName(instance.department),
      availability,
      assignedToMe: true,
      intro: instance.description || '',
      goodAt: [],
      cannotDo: [],
      lastWorkedAt: null,
      allowedModels: Array.isArray(instance.allowedModels) ? instance.allowedModels : [],
      skillIds: [],
      permissions,
      templateVersion: instance.templateVersion,
    };
  }), [instances, permissionOverrides, employeeStatuses]);

  // ── 工作 ─────────────────────────────────────────────────────────────
  const scriptJobs = useWorkScriptJobs(scopeKey, Boolean(userId && enterpriseId));
  const works = useMemo<WorkItem[]>(() => {
    const jobsByWork = new Map<string, (typeof scriptJobs)[number][]>();
    for (const job of scriptJobs) {
      const group = jobsByWork.get(job.taskId);
      if (group) group.push(job);
      else jobsByWork.set(job.taskId, [job]);
    }
    const items = scopedTasks.map(task => {
      const history = messagesByTask.current.get(task.id);
      const item = buildWorkItem({
        task,
        employees: myEmployees,
        messages: history,
        streamingText: streamingText.current.get(runtimeKey(task.id, task.activeRunId ?? latestRunByTask.current.get(task.id) ?? '')),
        streamingRunId: task.activeRunId ?? latestRunByTask.current.get(task.id),
        activities: runtimeActivities.current.get(runtimeKey(task.id, task.activeRunId ?? latestRunByTask.current.get(task.id) ?? '')) ?? [],
        activeEmployeeId: activeEmployeeByWork[task.id],
        plan: arrangement.plans[task.id],
        arrangementEvents: getArrangementDisplayEvents(arrangement.events, task.id, task.activeRunId ?? latestRunByTask.current.get(task.id) ?? ''),
        arrangementExecution: arrangement.executions[task.id],
      });
      const jobs = jobsByWork.get(task.id);
      return jobs ? { ...item, scriptJobs: jobs, backgroundSummary: summarizeScriptJobs(jobs) } : item;
    });
    const byId = new Map(items.map(item => [item.id, item]));
    const namedItems = items.map(item => {
      const root = item.executionGroup && byId.get(item.executionGroup.rootTaskId);
      return root ? { ...item, title: root.title, pinnedAt: root.pinnedAt } : item;
    });
    return mergePlanningRecords(namedItems, planningRecords, deletedTaskIds);
  }, [scopedTasks, myEmployees, activeEmployeeByWork, arrangement.plans, arrangement.events, arrangement.executions, planningRecords, deletedTaskIds, scriptJobs]);

  /** 员工是否正在处理工作，用于卡片状态。 */
  const employees = useMemo<SiliconEmployee[]>(() => {
    const busyIds = busyEmployeeIds(works);
    const lastWorked = new Map<string, number>();
    works.forEach(work => {
      new Set([...work.participants, work.currentEmployeeId].filter(Boolean)).forEach(id => {
        lastWorked.set(id, Math.max(lastWorked.get(id) ?? 0, work.updatedAt));
      });
    });
    const mine = myEmployees.map(employee => ({
      ...employee,
      availability: busyIds.has(employee.id) && employee.availability === 'ready' ? 'working' as const : employee.availability,
      lastWorkedAt: lastWorked.get(employee.id) ?? null,
      skillIds: skills.filter(skill => skill.bindings.some(binding => binding.subscriptionId === employee.id)).map(skill => skill.capability.id),
    }));
    return mine;
  }, [myEmployees, works, skills]);

  const organizationEmployees = useMemo(() => organizationData
    ? mapOrganizationEmployees(organizationData, employees) : [], [organizationData, employees]);
  const activeEnterpriseEmployeeIds = useMemo(() =>
    (organizationStatus === 'ready' || organizationStatus === 'empty') && organizationData?.enterprise.id === enterpriseId
      ? new Set(organizationData.employees.filter(employee => employee.active).map(employee => employee.employeeId))
      : null, [enterpriseId, organizationData, organizationStatus]);

  const currentUserAvatar = useMemo(() => {
    const member = organizationData?.members.find(item => item.userId === userId);
    return member ? { name: member.name, avatar: member.avatar, avatarAsset: member.avatarAsset ?? null } : null;
  }, [organizationData, userId]);

  const overview = useMemo<EnterpriseOverview>(() => ({
    id: enterpriseId,
    name: organizationData?.enterprise.name ?? enterpriseName,
    logo: organizationData?.enterprise.logo ?? null,
    mark: (organizationData?.enterprise.name ?? enterpriseName).slice(0, 1) || '企',
    // TODO 平台接口未开放：企业员工总数。至少不小于我可用的数量。
    totalEmployees: myEmployees.length,
    availableToMe: myEmployees.length,
    activeWorkCount: works.filter(work => work.isActive === true).length,
    needsMeCount: works.filter(work => work.status === 'waiting-user' || work.status === 'failed').length,
  }), [enterpriseId, enterpriseName, organizationData, myEmployees.length, works]);

  /** 模板的默认参与员工按职能匹配到我可用的员工上。 */
  const templates = useMemo<WorkTemplate[]>(() => WORK_TEMPLATES.map(template => ({
    ...template,
    employeeIds: template.steps.map((_, index) => myEmployees[index % Math.max(1, myEmployees.length)]?.id ?? '').filter(Boolean),
  })), [myEmployees]);

  // ── 已查阅 ────────────────────────────────────────────────────────────
  /**
   * 打开一项工作就算查阅过它。只有这一个记账点 ——
   * 记在导航这一层而不是各个入口上，从首页气泡、工作记录还是弹窗进来都算。
   */
  useEffect(() => {
    if (route.name !== 'work') return;
    const members = works.filter(item => (item.executionGroup?.rootTaskId ?? item.id) === route.workId);
    const selectedId = route.executionTaskId ?? (members.length === 1 ? members[0]!.id : members.length > 1 ? null : route.workId);
    const work = works.find(item => item.id === selectedId);
    if (!work) return;
    setReviewedAt(current => {
      if ((current[work.id] ?? 0) >= work.updatedAt) return current;
      // 顺手丢掉已经不存在的工作，否则这条记录会随删掉的工作一直堆下去。
      const next: Record<string, number> = { [work.id]: work.updatedAt };
      for (const item of works) {
        if (item.id !== work.id && current[item.id] !== undefined) next[item.id] = current[item.id]!;
      }
      try {
        window.localStorage.setItem(reviewedKey(enterpriseId), JSON.stringify(next));
      } catch {
        // 写不进去（无痕模式、配额满）只影响下次打开时会不会再提醒一次，不阻断本次使用。
      }
      return next;
    });
  }, [route, works, enterpriseId]);

  const unreviewedWorkIds = useMemo(
    () => new Set(works
      .filter(work => work.status === 'completed' && (reviewedAt[work.id] ?? 0) < work.updatedAt)
      .map(work => work.id)),
    [works, reviewedAt],
  );

  // ── 订阅本地工作与执行事件 ──────────────────────────────────────────────
  useEffect(() => {
    let active = true;
    const api = window.electronAPI;
    const notice = captureFeedback();
    const failedReads = new Set<string>();
    const readFailure = (key: string, result: { error?: { message?: string } }, operation: FeedbackOperation) => {
      if (!active || failedReads.has(key)) return;
      failedReads.add(key);
      notice.fail(responseError(result, operation), operation, `work-read:${operation}`, true);
    };
    const belongsToScope = (task: ClientTask) => task.ownerId === userId && task.ownerEnterpriseId === enterpriseId
      && !deletedTaskIds.has(task.id);
    setTasks([]);
    streamingText.current.clear();
    runtimeActivities.current.clear();
    latestRunByTask.current.clear();
    messagesByTask.current.clear();

    const messageVersions = new Map<string, number>();
    const observedRuns = new Map<string, string>();
    let receivedTaskList = false;
    let initialQueryRevision = 0;
    const pushedTaskIds = new Set<string>();
    setWorkListLoadState({ scopeKey, loading: true, error: null });
    const typeCache = new TaskReadCache(async task => {
      try {
        const result = await api.getTask(task.id);
        if (active && !deletedTaskIds.has(task.id) && result.success && result.task?.executionGroup) {
          const executionGroup = result.task.executionGroup;
          setTasks(current => current.map(item => item.id === task.id ? { ...item, executionGroup } : item));
        }
        if (active && (!result.success || result.task?.workType?.state === 'unavailable')) readFailure(`type:${task.id}`, result, 'workType');
        else failedReads.delete(`type:${task.id}`);
        return result.success && result.task?.workType ? result.task.workType : { state: 'unavailable' };
      } catch {
        readFailure(`type:${task.id}`, {}, 'workType');
        return { state: 'unavailable' };
      }
    }, (taskId, workType) => {
      if (!active) return;
      setTasks(current => current.map(task => task.id === taskId ? { ...task, workType } : task));
    });
    taskTypeCache.current = typeCache;
    const loadMessages = async (list: ClientTask[]) => {
      await Promise.all(list.map(async task => {
        const version = (messageVersions.get(task.id) ?? 0) + 1;
        messageVersions.set(task.id, version);
        const runId = task.activeRunId ?? latestRunByTask.current.get(task.id);
        const settled = task.activeRunId === null;
        try {
          const result = await api.getTaskMessages(task.id);
          if (!active || deletedTaskIds.has(task.id) || messageVersions.get(task.id) !== version) return;
          if (!result.success || !result.messages) { readFailure(`messages:${task.id}`, result, 'workMessages'); return; }
          failedReads.delete(`messages:${task.id}`);
          const messages = result.messages;
          messagesByTask.current.set(task.id, messages);
          if (settled && runId) streamingText.current.delete(runtimeKey(task.id, runId));
        } catch {
          // Keep the live response until persisted messages can be read successfully.
          readFailure(`messages:${task.id}`, {}, 'workMessages');
        }
      }));
      if (active) setTasks(current => [...current]);
    };
    const refreshMessages = (task: ClientTask) => {
      const previousRun = observedRuns.get(task.id);
      const state = `${task.activeRunId ?? ''}:${task.status}`;
      observedRuns.set(task.id, state);
      if (previousRun !== state) void loadMessages([task]);
    };

    const loadInitialTasks = () => {
      const revision = ++initialQueryRevision;
      setWorkListLoadState({ scopeKey, loading: true, error: null });
      void api.getAllTasks().then(result => {
        if (!active || revision !== initialQueryRevision) return;
        if (!result.success) {
          readFailure('list', result, 'workList');
          setWorkListLoadState({ scopeKey, loading: false, error: result.error?.message || '工作列表加载失败' });
          return;
        }
        failedReads.delete('list');
        const list = (result.tasks ?? []).filter(belongsToScope);
        setTasks(current => {
          const next = mergeInitialTaskQuery(current, list, pushedTaskIds, receivedTaskList, deletedTaskIds);
          typeCache.retain(next);
          next.forEach(typeCache.ensure.bind(typeCache));
          return next.map(task => typeCache.preserve(task));
        });
        list.forEach(refreshMessages);
        setWorkListLoadState({ scopeKey, loading: false, error: null });
      }).catch((loadError: unknown) => {
        if (!active || revision !== initialQueryRevision) return;
        readFailure('list', {}, 'workList');
        const message = loadError instanceof Error ? loadError.message : '工作列表加载失败';
        setWorkListLoadState({ scopeKey, loading: false, error: message });
        if (!receivedTaskList && pushedTaskIds.size === 0) setTasks([]);
      });
    };
    retryWorkListRef.current = loadInitialTasks;
    loadInitialTasks();

    const unsubscribeList = api.onTaskListUpdated(incoming => {
      if (!active) return;
      const list = incoming.filter(belongsToScope);
      receivedTaskList = true;
      setTasks(current => {
        const next = mergeTaskList(current, list, deletedTaskIds);
        typeCache.retain(next);
        list.forEach(typeCache.ensure.bind(typeCache));
        return next.map(task => typeCache.preserve(task));
      });
      list.forEach(refreshMessages);
    });
    const unsubscribeTask = api.onTaskUpdated(task => {
      if (!active || !belongsToScope(task)) return;
      pushedTaskIds.add(task.id);
      refreshMessages(task);
      setTasks(current => {
        const next = mergeTaskUpdate(current, task, deletedTaskIds);
        typeCache.retain(next);
        typeCache.ensure(task);
        return next.map(item => typeCache.preserve(item));
      });
    });
    const unsubscribePi = api.onPiEvent(event => {
      if (!active || deletedTaskIds.has(event.taskId)) return;
      // Work details subscribe to transcript events directly.
      if (event.type === 'arrangement_node_progress' || event.type === 'thinking_delta' || event.type === 'model_thinking') return;
      recordArrangementEvent(event);
      latestRunByTask.current.set(event.taskId, event.runId);
      const key = runtimeKey(event.taskId, event.runId);
      if (event.type === 'tool_execution_start') streamingText.current.markToolBoundary(key);
      streamingText.current.applyTextEvent(key, event);
      const previous = runtimeActivities.current.get(key) ?? [];
      const next = applyRuntimeEvent(previous, event);
      if (next !== previous) runtimeActivities.current.set(key, next);
      // agent_end can precede SDK retries; only retire live text after reading settled messages.
      setTasks(current => [...current]);
    });

    return () => {
      active = false;
      if (retryWorkListRef.current === loadInitialTasks) retryWorkListRef.current = null;
      unsubscribeList();
      unsubscribeTask();
      unsubscribePi();
      typeCache.dispose();
      if (taskTypeCache.current === typeCache) taskTypeCache.current = null;
    };
  }, [recordArrangementEvent, scopeKey, userId, enterpriseId, deletedTaskIds, captureFeedback]);

  const retryWorkTypes = useCallback(() => {
    const cache = taskTypeCache.current;
    if (!cache) return;
    setTasks(current => current.map(task => {
      if (task.workType?.state !== 'unavailable') return task;
      cache.retry(task);
      return { ...task, workType: undefined };
    }));
  }, []);

  // ── 导航 ─────────────────────────────────────────────────────────────
  const navigate = useCallback((next: AppRoute) => {
    if (!skillLeaveRegistry.mayLeave(scopeKey)) return;
    if (next.name === 'skills') setSkillPageRecord(current => ({ scopeKey, state: enterSkillPage(current.scopeKey === scopeKey ? current.state : createSkillPageState(), next) }));
    if (next.name === 'employees' && next.scope) setEmployeePageState(current => enterEmployeePage(current, next.scope));
    setRoute(current => {
      setHistory(stack => [...stack.slice(-19), current]);
      return next;
    });
  }, [skillLeaveRegistry, scopeKey]);

  const goBack = useCallback(() => {
    if (!skillLeaveRegistry.mayLeave(scopeKey)) return;
    setHistory(stack => {
      if (!stack.length) return stack;
      setRoute(stack[stack.length - 1]);
      return stack.slice(0, -1);
    });
  }, [skillLeaveRegistry, scopeKey]);

  const replaceRoute = useCallback((next: AppRoute) => {
    if (!skillLeaveRegistry.mayLeave(scopeKey)) return;
    if (next.name === 'skills') setSkillPageRecord(current => ({ scopeKey, state: enterSkillPage(current.scopeKey === scopeKey ? current.state : createSkillPageState(), next) }));
    setRoute(next);
  }, [skillLeaveRegistry, scopeKey]);

  // ── 工作动作 ──────────────────────────────────────────────────────────
  const run = useCallback(async (action: () => Promise<{ success: boolean; error?: { message: string } }>, operation: FeedbackOperation, quiet = false) => {
    const notice = captureFeedback();
    setBusy(true);
    try {
      const result = await action();
      if (!notice.isCurrent()) return false;
      if (!result.success) throw responseError(result, operation);
      return true;
    } catch (cause) {
      if (!notice.isCurrent()) return false;
      if (quiet) throw new UserFeedbackError(feedbackMessage(cause, operation));
      notice.fail(cause, operation);
      return false;
    } finally {
      if (notice.isCurrent()) setBusy(false);
    }
  }, [captureFeedback]);

  const conversationStartPending = useRef(false);
  const startConversation = useCallback(async (employeeId: string, text: string, options?: ConversationOptions) => {
    const notice = captureFeedback();
    if (conversationStartPending.current || !hasConversationInput(text, options?.attachmentRefs, options?.attachmentSessionId)) return false;
    const prompt = text.trim();
    const employee = employeeId === GENERAL_ASSISTANT_ID
      ? generalAssistant(myEmployees.filter(item => item.availability !== 'unavailable'))
      : myEmployees.find(item => item.id === employeeId);
    if (!employee) { notice.show('请选择需要使用的员工', 'warning'); return false; }
    const api = window.electronAPI;
    const title = prompt.length > 40 ? `${prompt.slice(0, 40)}…` : prompt || '附件消息';
    conversationStartPending.current = true;
    setBusy(true);
    try {
      const modelId = options?.modelId || resolveTaskModel(employee.allowedModels, defaultModelId);
      if (!modelId || !employee.allowedModels.includes(modelId)) throw new UserFeedbackError(employeeId === GENERAL_ASSISTANT_ID ? '通用助手没有可用的模型授权，请更换员工或联系平台管理员配置模型。' : '所选员工不支持当前模型，请重新选择');
      const permissions = options?.permissions ?? defaultConversationRunSettings(defaultConversationPermission).permissions;
      const fullFileAccess = permissions.preset === 'full-local';
      if (fullFileAccess && defaultConversationPermission !== 'full-local'
        && !await feedback.confirm({ ...CONVERSATION_FULL_FILE_ACCESS_CONFIRMATION, key: 'new-conversation-full-file-access' })) return false;
      if (!notice.isCurrent()) return false;
      const document = { ...conversationDocument(title, prompt, employeeId, modelId, { ...options, permissions }), ...(options?.attachmentRefs?.length ? { attachmentCandidates: options.attachmentRefs.map(attachment => ({ attachment, mustUse: true })), attachmentSessionId: options.attachmentSessionId } : {}) };
      const created = await api.createArrangementDraft(document);
      if (!notice.isCurrent()) return false;
      if (!created.success || !created.draft) throw responseError(created, 'create');
      let draft = created.draft;
      if (draft.attachmentCandidates?.length && draft.attachmentSessionId) {
        const updated = await api.updateArrangementInputs({ draftId: draft.id, expectedRevision: draft.revision, inputs: { attachmentSessionId: draft.attachmentSessionId, attachmentCandidates: draft.attachmentCandidates } });
        if (!notice.isCurrent()) return false;
        if (!updated.success || !updated.draft) throw responseError(updated, 'attachments');
        draft = updated.draft;
      }
      const input = { draftId: draft.id, expectedRevision: draft.revision };
      const started = await api.confirmAndStartArrangement({ ...input, idempotencyKey: crypto.randomUUID(),
        ...(fullFileAccess ? { approveConversationFullFileAccess: true as const } : {}),
        ...(options?.scheduledSourceTaskId ? { scheduledSourceTaskId: options.scheduledSourceTaskId } : {}),
      });
      if (!notice.isCurrent()) return false;
      if (!started.success || !started.execution) throw responseError(started, 'start');
      if (started.task) setTasks(current => {
        const latest = current.find(task => task.id === started.task!.id);
        // A pushed run/failure can arrive before the creation response.
        return mergeTaskUpdate(current, latest ? { ...latest, workType: started.task!.workType,
          ...(started.task!.scheduledFollowup ? { scheduledFollowup: started.task!.scheduledFollowup } : {}),
        } : started.task!, deletedTaskIds);
      });
      setActiveEmployeeByWork(current => ({ ...current, [started.execution!.id]: employeeId }));
      if (!options?.scheduledSourceTaskId) navigate({ name: 'work', workId: started.execution.id });
      return true;
    } catch (cause) {
      notice.fail(cause, 'create');
      return false;
    } finally {
      conversationStartPending.current = false;
      if (notice.isCurrent()) setBusy(false);
    }
  }, [myEmployees, navigate, captureFeedback, deletedTaskIds, defaultModelId, defaultConversationPermission, feedback]);

  const arrangeWork = useCallback(async (draft: ArrangeWorkDraft): Promise<boolean> => {
    const notice = captureFeedback();
    const steps = draft.steps;
    const problem = validateGraph(steps);
    if (!steps.length || problem) { notice.show(problem || '请先添加工作步骤', 'warning'); return false; }
    const kept = new Set(steps.map(step => step.id));
    const nodes = steps.map(step => {
      const employee = myEmployees.find(item => item.id === step.employeeId);
      return {
        id: step.id,
        subscriptionId: step.employeeId,
        modelId: draft.modelId || resolveTaskModel(employee?.allowedModels ?? [], defaultModelId),
        title: step.title,
        instruction: [step.title, step.input && `输入：${step.input}`].filter(Boolean).join('\n'),
        expectedOutput: step.output || step.title,
        dependsOn: step.dependsOn.filter(dep => kept.has(dep)),
        skillIds: [...step.skillIds],
        inputRefs: step.inputRefs ?? [],
        ...(step.knowledge ? { knowledge: step.knowledge } : {}),
        knowledgeQuery: step.knowledgeQuery,
      };
    });
    if (nodes.some(node => !node.modelId)) { notice.show('请选择需要使用的模型', 'warning'); return false; }
    const document: ArrangementDraftDocument = {
      schemaVersion: 1,
      mode: 'manual',
      knowledge: draft.knowledge,
      title: draft.title.trim() || draft.goal.trim().slice(0, 40),
      goal: draft.goal.trim() || draft.title.trim(),
      confirmedInputs: draft.confirmedInputs.filter(Boolean),
      sharedSkillIds: draft.sharedSkillIds.filter(Boolean),
      conversation: null,
      nodes,
      attachmentCandidates: draft.attachmentCandidates,
      attachmentSessionId: draft.attachmentSessionId,
      workspace: { mode: 'shared', path: draft.workDir?.trim() || null },
      permissions: { ...(draft.permissions ?? { preset: 'workspace-edit', approvalMode: 'confirm-each' }) },
      lastPlanning: null,
    };
    const api = window.electronAPI;
    setBusy(true);
    try {
      const created = await api.createArrangementDraft(document);
      if (!notice.isCurrent()) return false;
      if (!created.success || !created.draft) throw responseError(created, 'create');
      let createdDraft = created.draft;
      if (draft.attachmentSessionId && draft.attachmentCandidates?.length) {
        const updated = await api.updateArrangementInputs({ draftId: createdDraft.id, expectedRevision: createdDraft.revision, inputs: { attachmentSessionId: draft.attachmentSessionId, attachmentCandidates: draft.attachmentCandidates, nodes: nodes.map(node => ({ nodeId: node.id, inputRefs: node.inputRefs ?? [] })) } });
        if (!notice.isCurrent()) return false;
        if (!updated.success || !updated.draft) throw responseError(updated, 'attachments');
        createdDraft = updated.draft;
      }
      const preflight = await api.preflightArrangementDraft({ draftId: createdDraft.id, expectedRevision: createdDraft.revision });
      if (!notice.isCurrent()) return false;
      if (!preflight.success || !preflight.preflight?.canStart) throw responseError({ error: preflight.error ?? (preflight.preflight?.message ? { message: preflight.preflight.message } : undefined) }, 'preflight');
      const started = await api.confirmAndStartArrangement({ draftId: createdDraft.id, expectedRevision: createdDraft.revision, idempotencyKey: crypto.randomUUID(), ...(draft.permissions?.preset === 'full-local' ? { fullFileAccess: true as const } : {}) });
      if (!notice.isCurrent()) return false;
      if (!started.success || !started.execution) throw responseError(started, 'start');
      navigate({ name: 'work', workId: started.execution.id });
      return true;
    } catch (cause) {
      notice.fail(cause, 'start');
      return false;
    } finally {
      if (notice.isCurrent()) setBusy(false);
    }
  }, [myEmployees, navigate, captureFeedback, defaultModelId]);

  const { plans: conversationPlans } = arrangement;
  const sendMessage = useCallback(async (workId: string, text: string, attachments: AttachmentView[] = [], attachmentSessionId?: string, knowledge?: KnowledgeSelection, messageId: string = crypto.randomUUID(),
    scheduleDraftAction?: import('../../shared/scheduled-creation').ConversationScheduleDraftAction): Promise<boolean> => {
    const key = JSON.stringify([scopeKey, workId]);
    if (configurationChangesInFlight.current.has(key) || !hasConversationInput(text, attachments, attachmentSessionId)) return false;
    const prompt = text.trim();
    const notice = captureFeedback();
    const api = window.electronAPI;
    const send = async (approveConversationFullFileAccess = false): Promise<boolean> => {
      if (!notice.isCurrent() || configurationChangesInFlight.current.has(key)) return false;
      const result = await api.continueTask({ taskId: workId, messageId, prompt, knowledge, ...(scheduleDraftAction ? { scheduleDraftAction } : {}),
        ...(approveConversationFullFileAccess ? { approveConversationFullFileAccess: true as const } : {}),
        ...(attachments.length ? { attachmentSessionId, attachmentRefs: attachments.map(item => ({ attachmentId: item.attachmentId, sha256: item.sha256 })) } : {}) });
      if (!notice.isCurrent()) return false;
      if (!result.success) throw responseError(result, 'workSend');
      return true;
    };
    try {
      if (!scheduleDraftAction) {
        let plan: (typeof conversationPlans)[string] | undefined = conversationPlans[workId];
        let wechatFullFileAccess = false;
        if (!plan || (plan.permissions.preset === 'full-local' && plan.conversationFullFileAccess !== true)) {
          const result = await api.getArrangementPlan(workId);
          if (!notice.isCurrent()) return false;
          if (!result.success) throw responseError(result, 'workPlan');
          plan = result.plan ?? undefined;
          wechatFullFileAccess = result.wechatFullFileAccess === true;
        }
        if (plan?.mode === 'conversation' && plan.permissions.preset === 'full-local' && !plan.scheduledOrigin &&
            plan.conversationFullFileAccess !== true && !wechatFullFileAccess) {
          return await feedback.confirm({
            key: `continue-file-access:${JSON.stringify([scopeKey, workId, messageId])}`,
            title: '此会话的文件访问权限',
            message: CONVERSATION_FULL_FILE_ACCESS_CONFIRMATION.message + ' 不勾选则按工作区权限发送。',
            checkboxLabel: '允许此会话完全访问本机文件',
            actionLabel: '发送', busyLabel: '正在发送',
            onConfirm: async (_value, checked) => {
              try { return { success: await send(checked) }; }
              catch (error) { return { success: false, message: feedbackMessage(error, 'workSend') }; }
            },
          });
        }
      }
      return await send();
    } catch (error) { if (notice.isCurrent()) notice.fail(error, 'workSend'); return false; }
  }, [conversationPlans, captureFeedback, feedback, scopeKey]);

  const acceptPlan = arrangement.acceptPlan;
  const queueConfigurationChange = useCallback(async (workId: string, kind: 'employee' | 'model', target: string,
    action: (plan?: ArrangementPlanSnapshot) => Promise<{ success: boolean; plan?: ArrangementPlanSnapshot; error?: { message: string } }>) => {
    const key = JSON.stringify([scopeKey, workId]);
    const pending = configurationChangesInFlight.current;
    const previous = pending.get(key);
    if (previous?.[kind]) return;
    const notice = captureFeedback();
    const operation = kind === 'employee' ? 'workSwitch' : 'workModel';
    const tail = Promise.resolve().then(async () => {
      try {
        const preceding = await previous?.tail;
        if (!notice.isCurrent()) return { success: false };
        if (kind === 'model' && preceding && !preceding.success) {
          notice.show('员工切换未成功，请为当前员工重新选择模型。', 'warning');
          return { success: false };
        }
        const result = await action(preceding?.plan);
        if (!notice.isCurrent()) return { success: false };
        if (!result.success) throw responseError(result, operation);
        if (result.plan) acceptPlan(result.plan);
        if (kind === 'employee') setActiveEmployeeByWork(current => ({ ...current, [workId]: target }));
        return { success: true, plan: result.plan ?? preceding?.plan };
      } catch (error) {
        notice.fail(error, operation);
        return { success: false };
      } finally {
        const current = pending.get(key);
        if (current) {
          const remaining = { ...current, [kind]: undefined };
          if (remaining.employee || remaining.model) pending.set(key, remaining);
          else pending.delete(key);
          setConfigurationChanges(new Map(pending));
        }
      }
    });
    pending.set(key, { ...previous, [kind]: target, tail });
    setConfigurationChanges(new Map(pending));
    await tail;
  }, [scopeKey, captureFeedback, acceptPlan]);

  const switchEmployee = useCallback(async (workId: string, employeeId: string) => {
    const notice = captureFeedback();
    const general = employeeId === GENERAL_ASSISTANT_ID ? generalAssistant(myEmployees.filter(item => item.availability !== 'unavailable')) : undefined;
    if (!general && !myEmployees.some(item => item.id === employeeId)) { notice.show('所选员工当前不可用，请重新选择员工'); return; }
    if (general && !general.allowedModels.length) { notice.show('通用助手没有可用的模型授权，请更换员工或联系平台管理员配置模型。'); return; }
    await queueConfigurationChange(workId, 'employee', employeeId, precedingPlan => {
      const conversation = (precedingPlan ?? arrangement.plans[workId])?.conversation;
      const currentModel = conversation?.kind === 'general' ? conversation.modelId : conversation?.participants.find(item => item.subscriptionId === conversation.activeSubscriptionId)?.modelId;
      const modelId = general?.allowedModels.find(model => model === currentModel) ?? general?.allowedModels[0];
      return window.electronAPI.switchConversationEmployee(general
        ? { taskId: workId, kind: 'general', modelId: modelId! }
        : { taskId: workId, subscriptionId: employeeId });
    });
  }, [myEmployees, arrangement.plans, captureFeedback, queueConfigurationChange]);

  const switchModel = useCallback(async (workId: string, modelId: string) => {
    await queueConfigurationChange(workId, 'model', modelId, () => window.electronAPI.switchConversationModel({ taskId: workId, modelId }));
  }, [queueConfigurationChange]);

  const confirmStep = useCallback(async (workId: string) => {
    const work = works.find(item => item.id === workId);
    const execution = work?.arrangementExecution ?? arrangement.executions[workId];
    const nodeIds = execution?.nodes.filter(node => node.pendingConfirmation).map(node => node.nodeId) ?? [];
    if (nodeIds.length) await run(() => window.electronAPI.confirmArrangementNodes({ taskId: workId, nodeIds }), 'workConfirm');
  }, [arrangement.executions, run, works]);

  const stopWork = useCallback(async (workId: string, reason: string) => {
    const notice = captureFeedback();
    const stop = (token: string | null) => window.electronAPI.cancelTask(workId, reason.trim() || '用户终止了这项工作', token);
    let confirmation: import('../../shared/conversation-queue').ConversationStopConfirmation | undefined;
    const ok = await run(async () => {
      const result = await stop(null);
      confirmation = result.confirmation;
      return result;
    }, 'workStop');
    if (!ok || !notice.isCurrent() || !confirmation) return ok;
    const { count, token } = confirmation;
    return feedback.confirm({ key: `stop:${scopeKey}:${workId}:${token}`, message: `确认终止当前对话任务？同时会取消 ${count} 条待处理消息，已产生的内容仍保留。`, actionLabel: '终止', busyLabel: '正在终止',
      onConfirm: async () => {
        if (!notice.isCurrent()) return { success: false };
        const result = await stop(token);
        if (result.confirmation) return { success: false, message: '等待处理的消息已变化，请重新发起终止。' };
        return result.success ? { success: true } : { success: false, message: responseError(result, 'workStop').message };
      } });
  }, [run, feedback, scopeKey, captureFeedback]);

  const retryWork = useCallback(async (workId: string, nodeId?: string, inputReply?: import('../../shared/arrangement-input').ArrangementInputReply) => {
    await run(() => window.electronAPI.retryTask(nodeId ? { taskId: workId, nodeId, ...(inputReply ? { inputReply } : {}) } : workId), 'workRetry');
  }, [run]);

  const rerunInFlight = useRef(new Set<string>());
  const rerunWork = useCallback(async (workId: string, inputStrategy: 'current' | 'snapshot' = 'snapshot', discussionMessageId?: string) => {
    const work = works.find(item => item.id === workId);
    const rootTaskId = work?.executionGroup?.rootTaskId ?? workId;
    const key = JSON.stringify([scopeKey, rootTaskId]);
    if (rerunInFlight.current.has(key)) return;
    rerunInFlight.current.add(key);
    const notice = captureFeedback();
    try {
      // Scheduled reruns always refer to the selected occurrence, even from its conversation.
      const source = work?.scheduledOrigin ? work : works.filter(item => (item.executionGroup?.rootTaskId ?? item.id) === rootTaskId)
        .sort((a, b) => (b.executionGroup?.number ?? 1) - (a.executionGroup?.number ?? 1))[0];
      // The reply ID survives retries and is persisted in the new execution's group metadata.
      const requestId = discussionMessageId ?? crypto.randomUUID();
      const submit = (quiet = false) => run(async () => {
        const result = await window.electronAPI.rerunTask({ taskId: source?.id ?? workId, requestId, inputStrategy });
        if (notice.isCurrent() && result.success) {
          if ('scheduledRetry' in result) {
            const { definitionId, runId } = result.scheduledRetry;
            navigate({ name: 'scheduled', taskId: definitionId, runId, view: 'history' });
          } else {
            const task = result.task;
            setTasks(current => mergeTaskUpdate(current, task, deletedTaskIds));
            navigate({ name: 'work', workId: rootTaskId, executionTaskId: task.id });
          }
        }
        return result;
      }, 'workRetry', quiet);
      if (source?.scheduledOrigin || work?.scheduledOrigin) {
        const sourceDescription = inputStrategy === 'current' ? '本次会重新读取当前工作文件夹，不沿用原输入附件快照' : '本次沿用原输入附件快照';
        await feedback.confirm({ key: `rerun:${key}`, message: `确认重新执行这项定时工作？${sourceDescription}，使用当前已确认的配置和计划并立即启动；原历史记录和后续定时安排不变。发送或写入操作可能再次发生。`,
          actionLabel: '重新执行', busyLabel: '正在提交',
          onConfirm: async () => {
            if (!notice.isCurrent()) return { success: false, message: operationFailure('workRetry') };
            try {
              const success = await submit(true);
              return success ? { success: true } : { success: false, message: operationFailure('workRetry') };
            } catch (cause) {
              return { success: false, message: feedbackMessage(cause, 'workRetry') };
            }
          } });
      } else {
        await submit();
      }
    } finally { rerunInFlight.current.delete(key); }
  }, [scopeKey, works, captureFeedback, run, feedback, deletedTaskIds, navigate]);

  const updateWorkDetails = useCallback(async (workId: string, patch: { title?: string; pinned?: boolean }, quiet = false): Promise<boolean> => {
    const rootTaskId = works.find(work => work.id === workId)?.executionGroup?.rootTaskId ?? workId;
    const cache = taskTypeCache.current;
    const ok = await run(async () => {
      const result = await window.electronAPI.updateTaskDetails({ taskId: rootTaskId, ...patch });
      if (taskTypeCache.current === cache && result.success && result.task) {
        const updated = result.task;
        setTasks(current => current.map(task => (task.executionGroup?.rootTaskId ?? task.id) === rootTaskId ? {
          ...task,
          ...(patch.title !== undefined ? { title: updated.title } : {}),
          ...(patch.pinned !== undefined ? { pinnedAt: updated.pinnedAt ?? null } : {}),
        } : task));
      }
      return result;
    }, patch.title !== undefined ? 'workRename' : patch.pinned ? 'workPin' : 'workUnpin', quiet);
    return ok && taskTypeCache.current === cache;
  }, [run, works]);

  const renameWork = useCallback(async (workId: string, title?: string): Promise<boolean> => {
    const notice = captureFeedback();
    return feedback.confirm({ key: `rename:${scopeKey}:${workId}`, title: '重命名工作', message: '请输入工作名称',
      actionLabel: '保存名称', busyLabel: '正在保存', input: { label: '工作名称', value: title ?? works.find(work => work.id === workId)?.title ?? '', maxLength: 100 },
      validate: value => !value.trim() || Array.from(value).some(char => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127) ? '工作名称须为 1–100 个字符，不能包含换行或控制字符' : null,
      onConfirm: async value => {
        if (!notice.isCurrent()) return { success: false };
        try { return { success: await updateWorkDetails(workId, { title: value.trim() }, true) }; }
        catch (cause) { return { success: false, message: feedbackMessage(cause, 'workRename') }; }
      } });
  }, [updateWorkDetails, feedback, scopeKey, works, captureFeedback]);
  const setWorkPinned = useCallback((workId: string, pinned: boolean) => updateWorkDetails(workId, { pinned }), [updateWorkDetails]);

  const deleteWork = useCallback(async (workId: string): Promise<boolean> => {
    const planningRecord = planningController.getRecords().find(record => record.id === workId);
    if (planningRecord) {
      if (planningRecord.status === 'planning') { captureFeedback().show('请先取消编排，再删除记录', 'warning'); return false; }
      const notice = captureFeedback();
      return feedback.confirm({ key: `delete-planning:${scopeKey}:${workId}`, message: '确认删除这条规划记录？',
        actionLabel: '删除', busyLabel: '正在删除', onConfirm: async () => {
          try {
            const result = await window.electronAPI.deleteArrangementDraft(workId) as { success: boolean; error?: { message: string } };
            if (!result.success) throw responseError(result, 'workDelete');
            if (notice.isCurrent()) {
              planningController.remove(workId);
              setRoute(current => current.name === 'work' && current.workId === workId ? { name: 'records' } : current);
            }
            return { success: true };
          } catch (error) { return { success: false, message: feedbackMessage(error, 'workDelete') }; }
        } });
    }
    const rootTaskId = works.find(work => work.id === workId)?.executionGroup?.rootTaskId ?? workId;
    const memberIds = works.filter(work => (work.executionGroup?.rootTaskId ?? work.id) === rootTaskId).map(work => work.id);
    const runningScripts = works.filter(work => work.id === workId || memberIds.includes(work.id))
      .reduce((total, work) => total + (work.backgroundSummary?.active ?? 0), 0);
    const cache = taskTypeCache.current;
    const notice = captureFeedback();
    const ok = await feedback.confirm({ key: `delete:${scopeKey}:${workId}`,
      message: (memberIds.length > 1 ? `确认删除这项工作及其全部 ${memberIds.length} 次运行记录？已产出的文件仍保留。` : '确认删除这条工作记录？已产出的文件仍保留，此操作不会取消平台上的图片或视频任务。') +
        (runningScripts ? ` 这会停止 ${runningScripts} 项后台任务，不会撤销已提交的外部请求。` : ''),
      actionLabel: '删除', busyLabel: '正在删除', onConfirm: async () => {
        if (!notice.isCurrent()) return { success: false };
        try { return { success: await run(() => window.electronAPI.deleteTask(memberIds.length > 1 ? { taskId: workId, includeExecutions: true } : workId), 'workDelete', true) }; }
        catch (cause) { return { success: false, message: feedbackMessage(cause, 'workDelete') }; }
      } });
    if (ok && taskTypeCache.current === cache) {
      // Only successful deletions suppress snapshots already in flight before the IPC reply.
      for (const id of memberIds.length ? memberIds : [workId]) {
        deletedTaskIds.add(id);
        messagesByTask.current.delete(id);
        clearRuntimeState(id);
      }
      setTasks(current => {
        const next = current.filter(task => !deletedTaskIds.has(task.id));
        cache?.retain(next);
        return next;
      });
      setRoute(current => (current.name === 'work' && (current.workId === rootTaskId || memberIds.includes(current.workId)) ? { name: 'records' } : current));
    }
    return ok && taskTypeCache.current === cache;
  }, [clearRuntimeState, deletedTaskIds, run, feedback, scopeKey, captureFeedback, planningController, works]);

  // ── 常用工作 ──────────────────────────────────────────────────────────
  /** 写盘失败（无痕模式、配额满）不阻断界面：内存里仍然保留，只是下次打开会丢。 */
  const persistFlows = useCallback((next: SavedWorkFlow[]) => {
    setSavedFlows(next);
    try {
      window.localStorage.setItem(savedFlowsKey(enterpriseId), JSON.stringify(next));
      return true;
    } catch {
      captureFeedback().show('常用工作未能保存到本机，本机应用存储写入失败，请重启客户端后重试。');
      return false;
    }
  }, [enterpriseId, captureFeedback]);

  const saveFlow = useCallback((flow: Omit<SavedWorkFlow, 'id' | 'savedAt'>) => {
    const name = flow.name.trim();
    if (!name) { captureFeedback().show('请先给这个常用工作起个名字', 'warning'); return false; }
    if (!flow.steps.length) { captureFeedback().show('至少要有一个工作步骤才能保存', 'warning'); return false; }
    const entry: SavedWorkFlow = {
      ...flow,
      name,
      id: `flow-${Date.now().toString(36)}`,
      savedAt: Date.now(),
    };
    // 同名视为覆盖，避免列表里堆出一串「客户周报」。
    return persistFlows([entry, ...savedFlows.filter(item => item.name !== name)]);
  }, [savedFlows, persistFlows, captureFeedback]);

  const deleteSavedFlow = useCallback((flowId: string) => {
    persistFlows(savedFlows.filter(item => item.id !== flowId));
  }, [savedFlows, persistFlows]);

  const runSavedFlow = useCallback((flowId: string) => {
    const flow = savedFlows.find(item => item.id === flowId);
    if (!flow) return;
    // 保存时的员工可能已经不归我用了，进页面前先剔掉，让用户重新指派。
    const available = new Set(myEmployees.map(employee => employee.id));
    setArrangeSeed({
      title: flow.name,
      goal: flow.goal,
      confirmedInputs: flow.confirmedInputs,
      sharedSkillIds: flow.sharedSkillIds,
      steps: flow.steps.map(step => ({ ...step, employeeId: available.has(step.employeeId) ? step.employeeId : '' })),
    });
    navigate({ name: 'arrange', mode: 'manual' });
  }, [savedFlows, myEmployees, navigate]);

  const chooseFolder = useCallback(async (currentPath?: string) => {
    const notice = captureFeedback();
    try {
      const result = await window.electronAPI.selectDirectory(currentPath);
      if (!notice.isCurrent()) return null;
      if (result.error) throw responseError(result, 'directory');
      return result.success ? result.path ?? null : null;
    } catch (error) {
      notice.fail(error, 'directory');
      return null;
    }
  }, [captureFeedback]);

  // ── 本机操作权限 ───────────────────────────────────────────────────────
  const patchPermission = useCallback((employeeId: string, permissionId: OperationPermissionId, patch: Partial<OperationPermission>) => {
    setPermissionOverrides(current => {
      const base = current[employeeId] ?? defaultPermissions();
      return { ...current, [employeeId]: base.map(item => (item.id === permissionId ? { ...item, ...patch } : item)) };
    });
  }, []);

  const setPermission = useCallback((employeeId: string, permissionId: OperationPermissionId, enabled: boolean) => {
    patchPermission(employeeId, permissionId, { enabled });
  }, [patchPermission]);

  const setPermissionScope = useCallback((employeeId: string, permissionId: OperationPermissionId, scope: string) => {
    patchPermission(employeeId, permissionId, { scope, enabled: true });
  }, [patchPermission]);

  // ── 个人技能版本 ───────────────────────────────────────────────────────
  /**
   * 每次改动都顺手落盘。写操作放在 updater 里是为了拿到「改完之后」的完整数组：
   * StrictMode 下 updater 会跑两次，但写入内容完全相同，所以是幂等的。
   */
  return {
    ...skillLibrary,
    planningController,
    attachmentScopeKey: scopeKey,
    modelCatalog: modelCatalogState.scopeKey === scopeKey ? modelCatalogState.models : [],
    modelCatalogLoad: modelCatalogState.scopeKey === scopeKey
      ? { loading: modelCatalogState.loading, error: modelCatalogState.error, retry: () => { void refreshModelCatalog(); } }
      : { loading: true, error: null, retry: () => { void refreshModelCatalog(); } },
    overview, employees, myEmployees, templates, savedFlows, works, unreviewedWorkIds, route, busy, pendingEmployeeId, isSwitchingModel,
    employeePageState, updateEmployeePageState,
    skillPageState, updateSkillPageState, registerSkillLeaveGuard,
    employeeBackgroundRoute: employeeBackgroundRoute(route, history),
    canGoBack: history.length > 0,
    arrangeSeed, seedArrange: setArrangeSeed, userName,
    navigate, replaceRoute, retryWorkTypes, workListLoad, goBack,
    startConversation, arrangeWork, sendMessage, switchEmployee, switchModel, confirmStep,
    stopWork, retryWork, rerunWork, requestReplacementAccess: arrangement.requestReplacementAccess, renameWork, setWorkPinned, deleteWork,
    saveFlow, deleteSavedFlow, runSavedFlow,
    setPermission, setPermissionScope, chooseFolder,
    organizationMembers, organizationEmployees, activeEnterpriseEmployeeIds, organizationStatus, organizationError, currentUserAvatar,
    refreshOrganization,
    retryOrganization: () => { void refreshOrganization(); },
  };
}

/** 「已完成 N 个步骤」的统一算法，供页面直接使用。 */
export { completedStepCount };
