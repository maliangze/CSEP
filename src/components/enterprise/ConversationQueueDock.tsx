import { GripVertical, Send, SquarePen, Trash2, X } from 'lucide-react';
import { useState } from 'react';
import { CONVERSATION_QUEUE_LIMIT, type ConversationQueueView } from '../../shared/conversation-queue';
import { conversationDisplayText } from '../../features/enterprise/conversation-input';

export type ConversationQueueItemView = ConversationQueueView['items'][number];

interface Props {
  queue: ConversationQueueView;
  busy: boolean;
  isActive: boolean;
  workStatus: string;
  over: boolean;
  skipped: boolean;
  blockedRetry: boolean;
  configurationPending: boolean;
  conversationBusy: boolean;
  editingId?: string | null;
  onPrioritize: (entryId: string) => Promise<unknown>;
  onEdit: (item: ConversationQueueItemView) => Promise<unknown> | void;
  onCancelEdit?: () => void;
  onRemove: (entryId: string) => Promise<boolean>;
  onReorder: (entryId: string, toIndex: number) => Promise<boolean>;
  onResume: () => Promise<unknown>;
  onRecover: () => Promise<void>;
  onStopWork: () => void;
}

export function ConversationQueueDock({
  queue,
  busy,
  isActive,
  workStatus,
  over,
  skipped,
  blockedRetry,
  configurationPending,
  conversationBusy,
  editingId = null,
  onPrioritize,
  onEdit,
  onCancelEdit,
  onRemove,
  onReorder,
  onResume,
  onRecover,
  onStopWork,
}: Props): React.JSX.Element | null {
  const [draggedId, setDraggedId] = useState<string | null>(null);
  const [dragOverId, setDragOverId] = useState<string | null>(null);

  if (queue.items.length === 0 && !queue.failed) return null;

  const canSendNow = !blockedRetry
    && !queue.failed?.recoveryConfirmationRequired
    && ((isActive && !queue.paused && !queue.failed) || (!isActive && (queue.paused || !!queue.failed)));
  const canRetryOrContinue = !blockedRetry && (queue.paused || (!!queue.failed && !isActive));
  const showHeader = queue.paused || !!queue.failed || queue.items.length > 1;
  const canDragReorder = queue.items.length > 1 && !busy;

  const failedText = queue.failed
    ? conversationDisplayText(queue.failed.prompt, !!queue.failed.attachmentNames.length) || queue.failed.attachmentNames.join('、')
    : '';

  return (
    <section
      className="ent-conversation-queue ent-conversation-queue-dock"
      aria-label={`等待处理 ${queue.items.length}/${CONVERSATION_QUEUE_LIMIT}${queue.paused ? ' · 已暂停' : ''}`}
    >
      {showHeader ? (
        <div className={`ent-queue-dock-head${queue.failed || queue.items.length > 0 ? ' has-body' : ''}`}>
          <span className="ent-queue-dock-title">
            {queue.failed || queue.paused ? (
              <span className={`ent-queue-dock-dot${queue.failed ? ' is-failed' : ' is-paused'}`} aria-hidden />
            ) : null}
            等待处理 {queue.items.length}/{CONVERSATION_QUEUE_LIMIT}{queue.paused ? ' · 已暂停' : ''}
          </span>
          <div className="ent-queue-dock-head-actions">
            {canRetryOrContinue ? (
              <button
                type="button"
                className="ent-queue-action-btn primary"
                disabled={busy || isActive || configurationPending}
                onClick={() => void (queue.failed?.recoveryConfirmationRequired ? onRecover() : onResume())}
              >
                {queue.failed?.recoveryConfirmationRequired
                  ? '重建会话并继续'
                  : queue.failed || (!skipped && workStatus === 'failed')
                    ? '重试并继续'
                    : '继续处理'}
              </button>
            ) : null}
            {over ? (
              <button
                type="button"
                className="ent-queue-action-btn ghost"
                disabled={conversationBusy}
                onClick={onStopWork}
              >
                终止
              </button>
            ) : null}
          </div>
        </div>
      ) : null}

      {queue.failed ? (
        <div className="ent-queue-failed">
          <p>未完成：{failedText}</p>
          {!blockedRetry && queue.failed.recoveryConfirmationRequired ? (
            <p className="ent-queue-failed-note">会话文件已损坏，需要确认后根据任务历史重建上下文。</p>
          ) : null}
        </div>
      ) : null}

      {queue.items.length > 0 ? (
        <ol className="ent-queue-list">
          {queue.items.map((item, index) => {
            const isEditing = editingId === item.id;
            const text = conversationDisplayText(item.prompt, !!item.attachmentNames.length);
            const rowDraggable = canDragReorder && !isEditing;

            return (
              <li
                key={item.id}
                className={`ent-queue-row${rowDraggable ? ' is-draggable' : ''}${isEditing ? ' is-editing' : ''}${draggedId === item.id ? ' is-dragging' : ''}${dragOverId === item.id && draggedId !== item.id ? ' is-drag-over' : ''}`}
                draggable={rowDraggable}
                onDragStart={event => {
                  if (!rowDraggable) return;
                  setDraggedId(item.id);
                  event.dataTransfer.effectAllowed = 'move';
                  event.dataTransfer.setData('text/plain', item.id);
                }}
                onDragOver={event => {
                  if (!rowDraggable || !draggedId || draggedId === item.id) return;
                  event.preventDefault();
                  event.dataTransfer.dropEffect = 'move';
                  if (dragOverId !== item.id) setDragOverId(item.id);
                }}
                onDragLeave={() => {
                  if (dragOverId === item.id) setDragOverId(null);
                }}
                onDrop={event => {
                  event.preventDefault();
                  const sourceId = draggedId || event.dataTransfer.getData('text/plain');
                  setDraggedId(null);
                  setDragOverId(null);
                  if (sourceId && sourceId !== item.id) {
                    void onReorder(sourceId, index);
                  }
                }}
                onDragEnd={() => {
                  setDraggedId(null);
                  setDragOverId(null);
                }}
              >
                <span
                  className="ent-queue-grip"
                  aria-hidden
                  title={rowDraggable ? '拖动调整顺序' : undefined}
                >
                  <GripVertical size={13} />
                </span>

                <div className="ent-queue-copy">
                  <span className="ent-queue-text" title={text}>{text}</span>
                  {item.attachmentNames.length ? (
                    <small className="ent-queue-attachments">附件：{item.attachmentNames.join('、')}</small>
                  ) : null}
                </div>
                <div className="ent-queue-actions">
                  {isEditing ? (
                    <>
                      <span className="ent-queue-editing-tag">编辑中</span>
                      {onCancelEdit ? (
                        <button
                          type="button"
                          className="ent-queue-icon-btn"
                          disabled={busy}
                          title="取消编辑"
                          aria-label="取消编辑"
                          onClick={onCancelEdit}
                        >
                          <X size={14} aria-hidden />
                        </button>
                      ) : null}
                    </>
                  ) : (
                    <>
                      {canSendNow ? (
                        <button
                          type="button"
                          className="ent-queue-icon-btn send-now"
                          disabled={busy}
                          title={isActive ? '立即发送（打断当前回复并优先执行）' : queue.failed || workStatus === 'failed' ? '跳过失败项并立即发送' : '立即发送'}
                          aria-label="立即发送"
                          onClick={() => void onPrioritize(item.id)}
                        >
                          <Send size={14} aria-hidden />
                        </button>
                      ) : null}
                      {item.editable !== false ? (
                        <button
                          type="button"
                          className="ent-queue-icon-btn"
                          disabled={busy}
                          title="编辑（放入输入框修改）"
                          aria-label="编辑待发消息"
                          onClick={() => void onEdit(item)}
                        >
                          <SquarePen size={14} aria-hidden />
                        </button>
                      ) : null}
                      <button
                        type="button"
                        className="ent-queue-icon-btn danger"
                        disabled={busy}
                        title="删除"
                        aria-label="删除待发消息"
                        onClick={() => void onRemove(item.id)}
                      >
                        <Trash2 size={14} aria-hidden />
                      </button>
                    </>
                  )}
                </div>
              </li>
            );
          })}
        </ol>
      ) : null}
    </section>
  );
}
