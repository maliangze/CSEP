/**
 * 全局工具栏左侧控制侧栏，右侧展示全局操作。
 * 同时保留 Electron 拖拽区和 Windows 窗口按钮的安全空间。
 */

import type { ReactNode } from 'react';
import { PanelLeft } from 'lucide-react';
import { IconHint } from './IconHint';

interface Props {
  sidebarCollapsed: boolean;
  onToggleSidebar: () => void;
  /** 全局操作，靠右对齐。 */
  actions?: ReactNode;
}

export function AppTopBar({ actions, sidebarCollapsed, onToggleSidebar }: Props) {
  return (
    <header className="ent-top electron-drag-region">
      <IconHint label={sidebarCollapsed ? '展开侧栏' : '收起侧栏'} side="bottom">
        <button type="button" className="ent-top-sidebar-toggle" aria-label={sidebarCollapsed ? '展开侧栏' : '收起侧栏'} aria-expanded={!sidebarCollapsed} aria-controls="ent-primary-navigation" onClick={onToggleSidebar}>
          <PanelLeft size={20} strokeWidth={1.8} aria-hidden />
        </button>
      </IconHint>
      <span className="ent-top-slogan">
        <span className="ent-top-slogan-text">
          <strong>宇彤枢云</strong><span className="sr-only">：</span>让智能流动，让组织生长
        </span>
      </span>
      {actions ? <div className="ent-top-actions">{actions}</div> : null}
    </header>
  );
}
