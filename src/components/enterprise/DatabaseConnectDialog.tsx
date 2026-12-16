import * as Dialog from '@radix-ui/react-dialog';
import { Database, FileUp } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { databaseCredentialsSchema, databaseTypeNames, type DatabaseCredentials } from '../../shared/connectors';
import '../feedback/feedback.css';

const defaultPorts = { postgres: '5432', timescaledb: '5432', mysql: '3306', mariadb: '3306', oracle: '1521', sqlite: '' };
const databaseTypes = Object.keys(databaseTypeNames) as DatabaseCredentials['type'][];
const initial = { host: '', port: '5432', user: '', password: '', database: '', databasePath: '', readOnly: true };

export function DatabaseConnectDialog({ busy, progress, error, onConnect, onClose, restoreFocus }: {
  busy: boolean; progress?: string; error?: string; onConnect(credentials: DatabaseCredentials): Promise<boolean>; onClose(): void; restoreFocus(): void;
}): React.JSX.Element {
  const [type, setType] = useState<DatabaseCredentials['type']>('postgres');
  const [values, setValues] = useState(initial);
  const [validation, setValidation] = useState<string>();
  const [picking, setPicking] = useState(false);
  const connectButton = useRef<HTMLButtonElement>(null);
  const set = <K extends keyof typeof initial,>(key: K, value: typeof initial[K]) => {
    setValues(previous => ({ ...previous, [key]: value }));
    setValidation(undefined);
  };
  const locked = busy || picking;
  useEffect(() => { if (!locked && error) connectButton.current?.focus(); }, [error, locked]);
  const sqlite = type === 'sqlite';
  const oracle = type === 'oracle';
  const submit = async (event: React.FormEvent): Promise<void> => {
    event.preventDefault();
    if (locked) return;
    const { host, port, user, password, database, databasePath, readOnly } = values;
    const network = { type, host, port: Number(port), user, password, readOnly };
    const parsed = databaseCredentialsSchema.safeParse(sqlite ? { type, databasePath, readOnly }
      : oracle ? { ...network, serviceName: database } : { ...network, database });
    if (!parsed.success) {
      setValidation(sqlite ? '请选择 SQLite 数据库文件。' : '请检查数据库地址、端口、账号和数据库名称。');
      return;
    }
    setValidation(undefined);
    if (await onConnect(parsed.data)) onClose();
  };
  const pickFile = async (): Promise<void> => {
    setPicking(true);
    try {
      const result = await window.electronAPI.pickDatabaseFile();
      if (!result.success) throw new Error(result.error?.message || '无法打开文件选择窗口。');
      if (result.data) set('databasePath', result.data);
    } catch (cause) {
      setValidation(cause instanceof Error ? cause.message : '无法打开文件选择窗口。');
    } finally { setPicking(false); }
  };
  return <Dialog.Root open onOpenChange={open => { if (!open && !locked) onClose(); }}>
    <Dialog.Portal>
      <Dialog.Overlay className="feedback-overlay" />
      <Dialog.Content asChild onInteractOutside={event => event.preventDefault()} onCloseAutoFocus={event => { event.preventDefault(); restoreFocus(); }} onEscapeKeyDown={event => { if (locked) event.preventDefault(); }}>
        <form className="feedback-dialog database-connect-dialog" onSubmit={event => { void submit(event); }}>
          <Database size={24} aria-hidden />
          <div className="feedback-copy">
            <Dialog.Title className="feedback-title">连接数据库</Dialog.Title>
            <Dialog.Description className="feedback-description">首次连接时会下载本地组件。</Dialog.Description>
            <p className="feedback-description" role="status">{busy ? progress ?? '正在验证数据库连接' : ''}</p>
            <label className="feedback-field">数据库类型<select disabled={locked} value={type} onChange={event => {
              const selected = databaseTypes.find(item => item === event.target.value);
              if (!selected) return;
              setType(selected);
              setValues({ ...initial, port: defaultPorts[selected] });
              setValidation(undefined);
            }}>{databaseTypes.map(item => <option key={item} value={item}>{databaseTypeNames[item]}</option>)}</select></label>
            {sqlite ? <div className="feedback-field">SQLite 文件<div className="database-file"><input aria-label="SQLite 数据库文件路径" readOnly value={values.databasePath} placeholder="选择数据库文件" /><button type="button" className="ent-btn ghost" disabled={locked} onClick={() => { void pickFile(); }}><FileUp size={14} aria-hidden />选择</button></div></div> : <>
              <div className="database-network">
                <label className="feedback-field">主机<input autoComplete="off" required maxLength={253} disabled={locked} value={values.host} onChange={event => set('host', event.target.value)} /></label>
                <label className="feedback-field">端口<input type="number" min="1" max="65535" required disabled={locked} value={values.port} onChange={event => set('port', event.target.value)} /></label>
              </div>
              <label className="feedback-field">用户名<input autoComplete="username" required maxLength={128} disabled={locked} value={values.user} onChange={event => set('user', event.target.value)} /></label>
              <label className="feedback-field">密码<input type="password" autoComplete="new-password" maxLength={2048} disabled={locked} value={values.password} onChange={event => set('password', event.target.value)} /></label>
              <label className="feedback-field">{oracle ? '服务名' : '数据库名'}<input required maxLength={128} disabled={locked} value={values.database} onChange={event => set('database', event.target.value)} /></label>
            </>}
            <label className="feedback-checkbox"><input type="checkbox" checked={values.readOnly} disabled={locked} onChange={event => set('readOnly', event.target.checked)} /><span>只读连接</span></label>
            {!busy && (validation || error) ? <p className="feedback-validation" role="alert">{validation || error}</p> : null}
          </div>
          <div className="feedback-actions"><Dialog.Close asChild><button type="button" disabled={locked}>取消</button></Dialog.Close><button ref={connectButton} type="submit" className="feedback-primary" disabled={locked}>{busy ? '连接中' : '连接'}</button></div>
        </form>
      </Dialog.Content>
    </Dialog.Portal>
  </Dialog.Root>;
}
