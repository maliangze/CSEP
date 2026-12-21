import { useCallback, useEffect, useRef, useState } from 'react';
import { connectorStateSchema, type ConnectorCredentials, type ConnectorState, type ConnectorId } from '../../shared/connectors';

export function useConnectors(id: ConnectorId = 'dingtalk') {
  const [state, setState] = useState<ConnectorState>({ id, status: 'disconnected' });
  const [loading, setLoading] = useState(true);
  const [pendingAction, setPendingAction] = useState<'connect' | 'disconnect'>();
  const [failure, setFailure] = useState<{ message: string; source: 'state' | 'connect' | 'disconnect' }>();
  const [databaseConnectError, setDatabaseConnectError] = useState<string>();
  const mounted = useRef(true);
  const acting = useRef(false);
  const sequence = useRef(0);
  const available = typeof window.electronAPI?.getConnectorState === 'function';
  const hasDependency = Boolean(state.dependency);
  const refresh = useCallback(async () => {
    const request = ++sequence.current;
    if (!available) { setLoading(false); return; }
    try {
      const result = await window.electronAPI.getConnectorState(id);
      if (!mounted.current || request !== sequence.current) return;
      if (!result.success || !result.data) throw new Error(result.error?.message || '无法获取连接状态');
      const next = connectorStateSchema.parse(result.data);
      if (next.id !== id) throw new Error('连接器状态不匹配');
      setState(next);
      setFailure(undefined);
    } catch {
      if (mounted.current && request === sequence.current) setFailure({ message: '无法获取连接状态，请重试', source: 'state' });
    }
    finally { if (mounted.current && request === sequence.current) setLoading(false); }
  }, [available, id]);
  useEffect(() => { mounted.current = true; void refresh(); return () => { mounted.current = false; }; }, [refresh]);
  const databaseBusy = id === 'database' && Boolean(pendingAction);
  const hasWecomChannel = id === 'wecom' && Boolean(state.wecomChannel);
  useEffect(() => {
    if (!databaseBusy && state.status !== 'preparing' && state.status !== 'authorizing' && state.status !== 'connected' && !hasWecomChannel) return;
    const delay = databaseBusy || state.status === 'preparing' || hasDependency ? 500 : state.status === 'authorizing' ? 1500 : id === 'cad-toolbox' || id === 'wecom' ? 2000 : 15000;
    let stopped = false;
    let timer: number;
    const poll = async (): Promise<void> => { await refresh(); if (!stopped) timer = window.setTimeout(() => { void poll(); }, delay); };
    timer = window.setTimeout(() => { void poll(); }, delay);
    return () => { stopped = true; window.clearTimeout(timer); };
  }, [databaseBusy, id, state.status, hasWecomChannel, hasDependency, refresh]);
  const act = async (action: 'connect' | 'disconnect', credentials?: ConnectorCredentials): Promise<boolean> => {
    if (acting.current || !available) return false;
    acting.current = true;
    sequence.current++;
    setPendingAction(action); setFailure(undefined);
    setDatabaseConnectError(undefined);
    try {
      const result = await (action === 'disconnect' ? window.electronAPI.disconnectConnector(id)
        : id === 'database' && credentials && 'type' in credentials ? window.electronAPI.connectDatabase(credentials)
        : id === 'github' && credentials && 'token' in credentials ? window.electronAPI.connectGitHub(credentials)
        : id === 'yutong' && credentials && 'apiKey' in credentials ? window.electronAPI.connectYutong(credentials)
        : id === 'wangdiantong' && credentials && 'appSecret' in credentials ? window.electronAPI.connectWangdiantong(credentials)
        : id === 'qqmail' && credentials && 'email' in credentials ? window.electronAPI.connectQQMail(credentials)
        : id === 'mail-assistant' && credentials && 'email' in credentials ? window.electronAPI.connectMailAssistant(credentials)
        : window.electronAPI.connectConnector(id));
      if (!result.success) throw new Error(result.error?.message || '操作失败，请重试');
      await refresh();
      return mounted.current;
    } catch (cause) {
      await refresh();
      if (mounted.current) {
        const message = cause instanceof Error ? cause.message : '操作失败，请重试';
        if (id === 'database' && action === 'connect') setDatabaseConnectError(message);
        else setFailure({ message, source: action });
      }
      return false;
    } finally { acting.current = false; if (mounted.current) setPendingAction(undefined); }
  };
  return { state, loading, busy: Boolean(pendingAction), pendingAction, available, error: failure?.message, errorSource: failure?.source,
    databaseConnectError, clearDatabaseConnectError: () => setDatabaseConnectError(undefined),
    refresh, connect: (credentials?: ConnectorCredentials) => act('connect', credentials), disconnect: () => act('disconnect') };
}
