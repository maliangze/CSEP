import { Box, CheckCircle2, Database, Info, LoaderCircle, Mail, Plug, RefreshCw, Search, Unplug } from 'lucide-react';
import { useRef, useState } from 'react';
import { CONNECTOR_CATALOG } from '../../features/enterprise/connector-catalog';
import type { ConnectorDefinition } from '../../features/enterprise/connector-catalog';
import { useConnectors } from '../../features/enterprise/use-connectors';
import { connectorPreparationText } from '../../features/enterprise/connector-preparation';
import { QQMailConnectDialog } from '../../components/enterprise/QQMailConnectDialog';
import { GitHubConnectDialog } from '../../components/enterprise/GitHubConnectDialog';
import { WangdiantongConnectDialog } from '../../components/enterprise/WangdiantongConnectDialog'
import { YutongConnectDialog } from '../../components/enterprise/YutongConnectDialog';
import { MailAssistantConnectDialog } from '../../components/enterprise/MailAssistantConnectDialog';
import { DatabaseConnectDialog } from '../../components/enterprise/DatabaseConnectDialog';
import { DouyinConnectorActions } from '../../components/enterprise/DouyinConnectorActions';
import { WechatConnectorCard, wechatConnectorName, wechatConnectorCategory, wechatConnectorDescription } from '../../components/enterprise/WechatConnectorCard';
import { WecomChannelControls } from '../../components/enterprise/WecomChannelControls';
import '../../styles/connectors.css';

function ConnectorLogo({ connector }: { connector: ConnectorDefinition }): React.JSX.Element {
  const [failed, setFailed] = useState(false);
  return <span className="connector-logo">
    {connector.id === 'database' ? <Database size={25} aria-hidden /> : connector.id === 'mail-assistant' ? <Mail size={25} aria-hidden /> : connector.id === 'cad-toolbox' ? <Box size={25} aria-hidden /> : failed ? <Plug size={25} aria-hidden /> : <img className={connector.id === 'yutong' ? 'yutong-logo' : undefined} src={connector.logoUrl} alt="" onError={() => setFailed(true)} />}
  </span>;
}

function ConnectorEntry({ connector: selected, query, onDouyinStart, onOpenConversation }: { connector: ConnectorDefinition; query: string; onDouyinStart?: (prompt: string) => Promise<boolean>; onOpenConversation?: (id: string) => void }): React.JSX.Element | null {
  const connection = useConnectors(selected.id);
  const [mailOpen, setMailOpen] = useState(false);
  const [githubOpen, setGithubOpen] = useState(false);
  const [wangdiantongOpen, setWangdiantongOpen] = useState(false)
  const [yutongOpen, setYutongOpen] = useState(false);
  const [mailAssistantOpen, setMailAssistantOpen] = useState(false);
  const [databaseOpen, setDatabaseOpen] = useState(false);
  const connectButton = useRef<HTMLButtonElement>(null);
  const disconnectButton = useRef<HTMLButtonElement>(null);
  const { state, loading, busy, available } = connection;
  const connected = state.status === 'connected';
  const localCad = selected.id === 'cad-toolbox';
  const cadConnecting = localCad && connection.pendingAction === 'connect';
  const cadConnectionFailed = localCad && connection.errorSource === 'connect';
  const showConnected = connected && !cadConnecting && !cadConnectionFailed;
  const documentsOnly = connected && selected.id === 'dingtalk' && (!state.coverage || state.coverage === 'documents');
  const authorizing = state.status === 'authorizing';
  const preparing = state.status === 'preparing';
  const douyin = selected.id === 'douyin';
  const qr = douyin && authorizing ? state.douyinQr : undefined;
  const preparationText = connectorPreparationText(state);
  const statusText = !available ? '仅限桌面客户端' : loading ? '加载中' : state.dependency?.phase === 'downloading' ? '组件下载中' : state.dependency?.phase === 'verifying' ? '组件校验中' : cadConnecting ? '准备中' : cadConnectionFailed ? '连接失败' : connection.error ? '状态不可用' : connected ? '已连接' : preparing ? '准备中' : authorizing ? '授权中' : state.status === 'error' ? '连接失败' : '未连接';
  const status = <span className={`connector-status${showConnected ? ' connected' : ''}`}>{showConnected && !state.dependency ? <CheckCircle2 size={13} aria-hidden /> : preparing || cadConnecting || authorizing || loading || Boolean(state.dependency) ? <LoaderCircle size={13} className="spin" aria-hidden /> : <Unplug size={13} aria-hidden />}{statusText}</span>;
  if (!matchesConnector(selected, query)) return null;
  const formOpen = mailOpen || githubOpen || mailAssistantOpen || databaseOpen || yutongOpen || wangdiantongOpen;
  const failure = connection.error && !formOpen ? <div className="connector-error" role="alert">{connection.error}{cadConnectionFailed ? null : <button type="button" className="ent-btn ghost" onClick={() => { void connection.refresh(); }}><RefreshCw size={14} aria-hidden />重试</button>}</div> : null;
  const providerNotice = selected.id === 'kdocs' ? state.notice || '支持 WPS 个人账号；企业账号请使用 WPS 365' : selected.id === 'wecom' && connected ? undefined : state.notice || (douyin && authorizing ? '请用抖音「扫一扫」完成授权。' : undefined);
  const notice = cadConnecting && !preparationText ? '正在检查本地 CAD 环境，缺少组件时会下载。首次准备可能需要几分钟。'
    : formOpen || cadConnectionFailed ? null : !available ? localCad ? '请在桌面客户端中连接' : '请在桌面客户端中连接账号' : preparationText || state.error || providerNotice || (selected.id === 'github' ? connected ? state.readOnly ? '只读访问' : '已启用 Issue、评论与 PR 创建' : '使用 GitHub.com 个人访问令牌连接' : authorizing ? (selected.id === 'qqmail' ? '正在验证邮箱收发服务' : state.phase === 'setup' ? `请在浏览器中完成${selected.name}应用配置，随后继续账号授权` : `请在浏览器中完成${selected.name}授权`) : documentsOnly ? '当前仅有文档授权，请升级授权以连接更多业务' : null);
  return <article className="connector-card" aria-label={`${selected.name}连接器`}>
        <div className="connector-card-heading"><ConnectorLogo connector={selected} /><div><h3>{selected.name}</h3><span>{selected.category}</span></div>{status}</div>
        {failure}<p className="connector-card-description">{selected.description}</p>
        <div className="connector-capabilities">{selected.capabilities.slice(0, 4).map(capability => <span key={capability.name}>{capability.name}</span>)}</div>
        {notice ? <p className="connector-notice" role={state.error && !cadConnecting ? 'alert' : 'status'}><Info size={14} aria-hidden /><span>{notice}</span></p> : null}
        {selected.id === 'wecom' && state.wecomChannel ? <WecomChannelControls state={state.wecomChannel} refresh={connection.refresh} onOpenConversation={onOpenConversation} /> : null}
        {qr ? <div className="douyin-authorization">
          <img className="wechat-qr" src={`data:image/png;base64,${qr.png}`} alt="抖音登录二维码" />
          <a className="github-token-link" href="https://lf3-cdn-tos.draftstatic.com/obj/ies-hotsoon-draft/microapp/86028a46-aa98-44d8-96eb-7b6add11cbe9.html" target="_blank" rel="noreferrer">抖音 CLI 使用说明</a>
        </div> : null}
        {douyin && available && !authorizing && !preparing ? <DouyinConnectorActions enabled={connected} onStart={onDouyinStart} /> : null}
        {preparing || state.dependency ? <progress className="connector-progress" aria-label={`${selected.name}组件准备进度`}
          value={state.dependency?.received} max={state.dependency?.total} /> : null}
        <footer>
          <span>{localCad ? 'cadgen MCP 0.7.21' : selected.id === 'mail-assistant' ? connected ? state.accountLabel || '邮箱已连接' : '邮箱授权码连接'
            : preparing ? '准备连接器组件'
            : selected.id === 'database' ? connected ? state.accountLabel : authorizing ? '验证数据库连接' : '本机连接'
            : documentsOnly ? '文档已连接，可升级授权'
            : connected ? (['qqmail', 'github', 'douyin'].includes(selected.id) && state.accountLabel) || `${selected.name}账号已连接`
            : selected.id === 'github' ? authorizing ? '验证 GitHub 中' : '个人访问令牌连接'
            : selected.id === 'wangdiantong' ? authorizing ? '正在验证连接' : '旗舰版 OpenAPI 连接'
            : selected.id === 'yutong' ? authorizing ? '正在验证连接' : '员工 API Key 连接'
            : selected.id === 'qqmail' ? authorizing ? '验证邮箱中' : '邮箱授权码连接'
            : authorizing ? douyin ? '个人账号扫码授权' : '等待浏览器授权'
            : selected.id === 'wecom' ? '企业微信扫码授权' : '个人账号授权'}</span>
          <div className="connector-actions" role="group" aria-label={`${selected.name}连接操作`}>
            {connected || authorizing || preparing || state.canDisconnect ? <button ref={disconnectButton} type="button" className="ent-btn ghost" disabled={!available || loading || busy} onClick={() => { void connection.disconnect(); }}><Unplug size={15} aria-hidden />{preparing ? '取消准备' : authorizing ? selected.id === 'database' ? '取消连接' : '取消授权' : '断开连接'}</button> : null}
            {!preparing && (!authorizing || formOpen) && !state.unavailable ? <button ref={connectButton} type="button" className="ent-btn" disabled={!available || loading || busy || !selected.authorizationAvailable} onClick={() => {
              if (selected.id === 'github') setGithubOpen(true);
              else if (selected.id === 'wangdiantong') setWangdiantongOpen(true);
              else if (selected.id === 'yutong') setYutongOpen(true);
              else if (selected.id === 'qqmail') setMailOpen(true);
              else if (selected.id === 'mail-assistant') setMailAssistantOpen(true);
              else if (selected.id === 'database') setDatabaseOpen(true);
              else void connection.connect();
            }}>{busy ? <LoaderCircle size={15} className="spin" aria-hidden /> : <Plug size={15} aria-hidden />}{cadConnecting ? '正在连接' : cadConnectionFailed ? '重试连接' : documentsOnly ? '升级授权' : connected ? localCad || selected.id === 'database' ? '重新连接' : '重新授权' : state.status === 'error' ? '重试连接' : `连接${selected.name}`}</button> : null}
          </div>
        </footer>
        {mailOpen ? <QQMailConnectDialog busy={busy} error={connection.error} account={state.accountLabel} onConnect={connection.connect} onClose={() => setMailOpen(false)} restoreFocus={() => connectButton.current?.focus()} /> : null}
        {githubOpen ? <GitHubConnectDialog busy={busy} error={connection.error} onConnect={connection.connect} onClose={() => setGithubOpen(false)} restoreFocus={() => connectButton.current?.focus()} /> : null}
        {wangdiantongOpen ? <WangdiantongConnectDialog busy={busy} error={connection.error} onConnect={connection.connect} onClose={() => setWangdiantongOpen(false)} restoreFocus={() => connectButton.current?.focus()} /> : null}
        {yutongOpen ? <YutongConnectDialog busy={busy} error={connection.error} onConnect={connection.connect} onClose={() => setYutongOpen(false)} restoreFocus={() => connectButton.current?.focus()} /> : null}
        {mailAssistantOpen ? <MailAssistantConnectDialog busy={busy} error={connection.error} account={state.accountLabel} onConnect={connection.connect} onClose={() => setMailAssistantOpen(false)} restoreFocus={() => connectButton.current?.focus()} /> : null}
        {databaseOpen ? <DatabaseConnectDialog busy={busy} progress={preparationText} error={connection.databaseConnectError} onConnect={connection.connect} onClose={() => {
          setDatabaseOpen(false);
          connection.clearDatabaseConnectError();
        }} restoreFocus={() => (connectButton.current ?? disconnectButton.current)?.focus()} /> : null}
      </article>;
}

function matchesConnector(connector: ConnectorDefinition, query: string): boolean {
  const alias = connector.id === 'mail-assistant' ? ' mail-assistant' : '';
  return `${connector.name} ${connector.category} ${connector.description}${alias}`.toLowerCase().includes(query.trim().toLowerCase());
}

export function ConnectorsPage({ onOpenConversation, onDouyinStart }: { onOpenConversation?: (taskId: string) => void; onDouyinStart?: (prompt: string) => Promise<boolean> }): React.JSX.Element {
  const [query, setQuery] = useState('');
  const filtered = CONNECTOR_CATALOG.filter(connector => matchesConnector(connector, query));
  const showWechat = `${wechatConnectorName} ${wechatConnectorCategory} ${wechatConnectorDescription}`.toLowerCase().includes(query.trim().toLowerCase());
  return <main className="ent-page connectors-page">
    <header className="connectors-heading"><h1>连接器</h1></header>
    <div className="connectors-toolbar">
      <h2>全部连接器 <span>{CONNECTOR_CATALOG.length + 1}</span></h2>
      <label className="connectors-search"><Search size={16} aria-hidden /><input type="search" aria-label="搜索连接器" placeholder="搜索连接器" value={query} onChange={event => setQuery(event.target.value)} /></label>
    </div>
    <div className="connectors-grid">{CONNECTOR_CATALOG.map(connector => <ConnectorEntry key={connector.id} connector={connector} query={query} onDouyinStart={onDouyinStart} onOpenConversation={onOpenConversation} />)}{showWechat ? <WechatConnectorCard onOpenConversation={onOpenConversation} /> : null}</div>
    {!filtered.length && !showWechat ? <div className="connectors-empty" role="status"><Search size={26} aria-hidden /><h3>没有找到匹配的连接器</h3><button type="button" className="ent-btn ghost" onClick={() => setQuery('')}>清除搜索</button></div> : null}
  </main>;
}
