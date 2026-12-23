import { Children, createContext, isValidElement, memo, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import type { WorkDeliverable } from '../../features/enterprise/types';
import { attachmentDocumentFormat } from '../../shared/document-preview';
import { DocumentPreviewButton } from '../workspace/DocumentPreviewButton';
import Markdown, { type Components } from 'react-markdown';
import { hideCadViewerLinks, hideLocalResultLinks, messageRemarkPlugins } from '../../features/enterprise/message-markdown';
import { textCopyHandlers, type CopyMenuHandler } from '../ContentCopyMenu';

const COPY_FEEDBACK_MS = 2500;

interface MessageContentProps {
  content: string;
  hideCadViewerLinks?: boolean;
  documents?: { taskId: string; root: string; files: readonly WorkDeliverable[] };
  localResultPaths?: readonly string[];
  onCopyMenu?: CopyMenuHandler;
}

interface CopyTextProps {
  text: string;
  label: string;
}

function CopyText({ text, label }: CopyTextProps) {
  const [feedback, setFeedback] = useState('');
  const timer = useRef<ReturnType<typeof setTimeout>>();
  useEffect(() => () => clearTimeout(timer.current), []);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setFeedback('已复制');
    } catch {
      setFeedback('复制失败，请手动选择文本');
    }
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setFeedback(''), COPY_FEEDBACK_MS);
  };
  return <span className="ent-message-copy">
    <button type="button" className="ent-btn sm" onClick={() => void copy()}>{label}</button>
    <span role="status">{feedback}</span>
  </span>;
}

function textOf(children: ReactNode): string {
  return Children.toArray(children).map(child => {
    if (typeof child === 'string' || typeof child === 'number') return String(child);
    return isValidElement<{ children?: ReactNode }>(child) ? textOf(child.props.children) : '';
  }).join('');
}

const Documents = createContext<MessageContentProps['documents']>(undefined);

// A model path can only select an existing task file. It never becomes an IPC argument or a DOM URL.
function linkedDocument(url: string, documents: NonNullable<MessageContentProps['documents']>) {
  let path: string;
  try { path = decodeURIComponent(url).replaceAll('\\', '/'); } catch { return; }
  if (/^file:\/\/\//i.test(path)) path = path.slice(7).replace(/^\/(?=[a-z]:\/)/i, '');
  if (!path || path.startsWith('//') || /[\p{Cc}?#]/u.test(path) || path.split('/').includes('..')) return;
  const windows = /^[a-z]:[\\/]/i.test(documents.root);
  const normalize = (raw: string) => {
    const value = raw.replaceAll('\\', '/');
    return windows ? value.toLowerCase() : value;
  };
  const root = normalize(documents.root).replace(/\/+$/, '') + '/';
  const absolute = (value: string) => /^(?:[a-z]:\/|\/)/i.test(value) ? value : root + value.replace(/^\.\//, '');
  const target = absolute(normalize(path));
  if (!target.startsWith(root) || target.slice(root.length).includes(':')) return;
  return documents.files.find(file => file.path && !file.nodeId && !file.sourceArtifact && absolute(normalize(file.path)) === target);
}

function MessageLink({ href, children }: { href?: string; children?: ReactNode }) {
  const documents = useContext(Documents);
  if (href && safeUrl(href)) return <a href={href} target="_blank" rel="noopener noreferrer">{children}</a>;
  if (documents && href) {
    const file = linkedDocument(href, documents);
    const format = file && attachmentDocumentFormat(file.name);
    if (file && format) return <DocumentPreviewButton taskId={documents.taskId} fileId={file.id}
      name={file.name} format={format} version={file.previewVersion} className="ent-document-link" linkText={textOf(children) || file.name} />;
  }
  return <span>{children}</span>;
}
const components: Components = {
  a: MessageLink,
  img: ({ alt }) => <span className="ent-hint">[图片：{alt || '未加载'}]</span>,
  table: ({ children }) => <div className="ent-markdown-table" tabIndex={0} role="region" aria-label="表格，可横向滚动"><table>{children}</table></div>,
  pre: ({ children }) => <div className="ent-code-block">
    <CopyText text={textOf(children)} label="复制代码" />
    <pre tabIndex={0}>{children}</pre>
  </div>,
};
const safeUrl = (url: string): string => /^https?:\/\//i.test(url) ? url : '';

const conversationPlugins = [...messageRemarkPlugins, hideCadViewerLinks];

export const MessageContent = memo(function MessageContent({ content, hideCadViewerLinks: hideViewer, documents, localResultPaths, onCopyMenu }: MessageContentProps) {
  const plugins = hideViewer ? conversationPlugins : messageRemarkPlugins;
  return <Documents.Provider value={documents}><div className="ent-markdown" {...(onCopyMenu ? { tabIndex: 0, ...textCopyHandlers(onCopyMenu, content) } : undefined)}>
    <Markdown skipHtml remarkPlugins={localResultPaths?.length ? [...plugins, [hideLocalResultLinks, localResultPaths]] : plugins}
      components={components}
      urlTransform={(url, key, node) => documents && key === 'href' && node.tagName === 'a' ? url : safeUrl(url)}>{content}</Markdown>
  </div></Documents.Provider>;
});
