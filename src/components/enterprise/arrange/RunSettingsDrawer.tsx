/**
 * 编排输入区的运行参数控件。
 * 视觉上嵌入 Codex/Claude 风格的输入框，不再单独显示“运行设置”标题或右侧抽屉。
 */

import { FolderOpen, ShieldCheck } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { ModelSelector } from '../ModelSelector';
import { FULL_FILE_ACCESS_CONFIRMATION, RUN_PERMISSIONS, type RunSettings } from '../../../features/enterprise/run-settings';
import { formatDirectoryPath } from '../../../shared/path-display';
import { useOptionalFeedback } from '../../feedback/FeedbackProvider';

interface SharedProps {
  settings: RunSettings;
  models: string[];
  conversation?: boolean;
  allowEmptyModel?: boolean;
  portalWithinControl?: boolean;
  onChange: (patch: Partial<RunSettings>) => void;
}

interface DirectoryProps {
  settings: RunSettings;
  onChange: (patch: Partial<RunSettings>) => void;
  onChooseFolder: (currentPath?: string) => Promise<string | null>;
  allowedPresets?: RunSettings['permissions']['preset'][];
  inheritDefaultDirectory?: boolean;
  showConfiguredDefault?: boolean;
  confirmOnStart?: boolean;
  scheduled?: boolean;
  disabled?: boolean;
}

type PermissionPreset = RunSettings['permissions']['preset'];

export function RunPermissionSelect({ preset, onChange, allowedPresets, disabled, conversation, scheduled }: {
  preset: PermissionPreset;
  onChange: (preset: PermissionPreset) => void;
  allowedPresets?: PermissionPreset[];
  disabled?: boolean;
  conversation?: boolean;
  scheduled?: boolean;
}) {
  const permission = RUN_PERMISSIONS.find(item => item.id === preset);
  const hint = scheduled ? (preset === 'full-local' ? '此定时任务每次运行可读写工作区外受支持的本机文件。'
    : preset === 'read-only' ? '此定时任务可以读取和搜索，不生成或修改文件。' : '此定时任务可在所选工作区内新建成果。')
    : conversation && preset === 'full-local' ? '授权后，此会话及其续聊可访问工作区外的本机文件。'
    : conversation && preset === 'read-only' ? '可以读取和搜索；新建或修改文件均需逐次审批。' : permission?.hint ?? '访问权限';
  return <label className="ent-rs-compact ent-rs-permission" title={hint}>
    <ShieldCheck size={14} aria-hidden />
    <select aria-label="访问权限" value={preset} disabled={disabled} onChange={event => {
      const selected = RUN_PERMISSIONS.find(item => item.id === event.target.value);
      if (selected && (!allowedPresets || allowedPresets.includes(selected.id))) onChange(selected.id);
    }}>
      {RUN_PERMISSIONS.filter(item => !allowedPresets || allowedPresets.includes(item.id)).map(item => <option key={item.id} value={item.id}>{item.label}</option>)}
    </select>
  </label>;
}

interface Props extends SharedProps, DirectoryProps {
  open: boolean;
  onOpen: () => void;
  onClose: () => void;
}

function directoryLabel(workDir: string): string {
  return workDir.trim() ? formatDirectoryPath(workDir) : '选择目录';
}

/**
 * 目录按钮旁的下拉：本次工作的运行环境。
 *
 * 权限预设与审批开关原先挤在输入框底栏，与模型选择并排。它们在界面上表现为
 * 一个「只读」下拉和一个无可见文字的空方框（审批开关只有 sr-only 标签），
 * 既占位又读不懂。这里把两者移到目录行——语义上它们和「选哪个目录」同属
 * 「这次工作在什么环境下跑」，放在一起才讲得通。
 */
export function RunSettingsDirectory({ settings, onChange, onChooseFolder, allowedPresets, inheritDefaultDirectory = false, showConfiguredDefault = true, confirmOnStart, scheduled, disabled }: DirectoryProps) {
  const [defaultWorkspacePath, setDefaultWorkspacePath] = useState('');
  const currentDirectory = useRef({ workDir: settings.workDir, onChange, inheritDefaultDirectory });
  currentDirectory.current = { workDir: settings.workDir, onChange, inheritDefaultDirectory };
  const feedback = useOptionalFeedback();
  const choosePermission = async (preset: PermissionPreset) => {
    if (!scheduled && !confirmOnStart && preset === 'full-local' && !await feedback?.confirm(FULL_FILE_ACCESS_CONFIRMATION)) return;
    onChange({ permissions: { ...settings.permissions, preset, approvalMode: 'confirm-each' } });
  };

  useEffect(() => {
    if (!showConfiguredDefault) return;
    let changedDuringLoad = false;
    const applyDefaultDirectory = (path: string) => {
      setDefaultWorkspacePath(path);
      const current = currentDirectory.current;
      if (path && current.inheritDefaultDirectory && !current.workDir.trim()) current.onChange({ workDir: path });
    };
    const onDefaultWorkspaceChanged = (event: Event) => {
      changedDuringLoad = true;
      applyDefaultDirectory((event as CustomEvent<string | null>).detail ?? '');
    };
    if (settings.workDir.trim()) {
      setDefaultWorkspacePath('');
    }
    let mounted = true;
    void window.electronAPI.getDefaultWorkspaceDirectory().then(result => {
      if (mounted && !changedDuringLoad && result.success && result.path) applyDefaultDirectory(result.path);
    }).catch(() => undefined);
    window.addEventListener('default-workspace-directory-changed', onDefaultWorkspaceChanged);
    return () => {
      mounted = false;
      window.removeEventListener('default-workspace-directory-changed', onDefaultWorkspaceChanged);
    };
  }, [settings.workDir, showConfiguredDefault]);

  const displayPath = settings.workDir.trim() || (showConfiguredDefault ? defaultWorkspacePath : '');

  return (
    <div className="ent-rs-env">
      <button
        type="button"
        className="ent-rs-directory"
        title={displayPath || '选择本次工作的目录'}
        onClick={() => void onChooseFolder(settings.workDir).then(path => { if (path) onChange({ workDir: path }); })}
      >
        <FolderOpen size={16} aria-hidden />
        <span>{directoryLabel(displayPath)}</span>
      </button>

      <RunPermissionSelect preset={settings.permissions.preset} onChange={preset => void choosePermission(preset)} allowedPresets={allowedPresets} disabled={disabled} conversation={confirmOnStart} scheduled={scheduled} />

    </div>
  );
}

export function RunSettingsBar({ settings, models, conversation = false, allowEmptyModel = false, portalWithinControl = false, onChange }: SharedProps) {
  const modelLabel = settings.modelId || (conversation ? models[0] : '') || '模型';

  return (
    <div className="ent-rs-inline">
      <ModelSelector
        portalWithinControl={portalWithinControl}
        models={models}
        value={models.includes(settings.modelId) ? settings.modelId : conversation ? models[0] ?? '' : ''}
        title={modelLabel}
        allowEmpty={allowEmptyModel}
        onChange={modelId => onChange({ modelId })}
      />
    </div>
  );
}

/** 兼容旧调用方；新的页面将目录按钮和底部控件分别嵌入输入组件。 */
export function RunSettingsDrawer(props: Props) {
  return (
    <div className="ent-rs-legacy">
      <RunSettingsDirectory settings={props.settings} onChange={props.onChange} onChooseFolder={props.onChooseFolder} />
      <RunSettingsBar settings={props.settings} models={props.models} conversation={props.conversation} allowEmptyModel={props.allowEmptyModel} onChange={props.onChange} />
    </div>
  );
}
