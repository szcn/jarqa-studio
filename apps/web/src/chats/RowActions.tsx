import { CONVERSATION_TITLE_MAX } from '@studio/contracts';
import { Archive, ArchiveRestore, Ellipsis, Pencil, Trash2 } from 'lucide-react';
import { useEffect, useRef, useState, type KeyboardEvent, type RefObject } from 'react';
import { useChat, type ActionResult, type ChatError } from '../chat/store';
import { Button, IconButton, Menu, toast } from '../ds';
import { t } from '../i18n';
import { cx } from '../lib/cx';

/**
 * K-450: what a person does to one of their conversations from a list row: rename in place,
 * archive / unarchive, delete after a confirmation in the row. The behaviour is the sidebar
 * list's (`chat/ConversationList`, removed by K-450), moved to the table row and the card of
 * `/chats`; the calls are the chat store's own (`renameConversation`, `setArchived`,
 * `deleteConversation`).
 */

function reportFailure(error: ChatError) {
  toast({
    tone: 'failure',
    title: t('chat.list.actionFailed'),
    description: t(error.key, error.params),
  });
}

export type RowMode = 'view' | 'rename' | 'confirm-delete';
/** How long after opening the rename field a loss of focus is the closing menu's doing. */
const SETTLE_MS = 400;

export interface RowTarget {
  id: string;
  /** The title as it is stored; may be empty. */
  title: string;
  archived: boolean;
}

export function RenameField({
  target,
  onDone,
  className,
}: {
  target: RowTarget;
  onDone(): void;
  className?: string;
}) {
  const [title, setTitle] = useState(target.title);
  const input = useRef<HTMLInputElement>(null);
  const finished = useRef(false);
  const mountedAt = useRef(0);

  useEffect(() => {
    mountedAt.current = performance.now();
    input.current?.focus();
    input.current?.select();
  }, []);

  /**
   * The menu that opened this field closes after it has mounted and hands focus back to where
   * its trigger was. That is not the user leaving the field, so focus returns here instead of
   * ending the rename.
   */
  function onBlur() {
    if (performance.now() - mountedAt.current < SETTLE_MS) {
      requestAnimationFrame(() => {
        if (!finished.current) input.current?.focus();
      });
      return;
    }
    void commit();
  }

  async function commit() {
    if (finished.current) return;
    finished.current = true;
    const next = title.trim();
    onDone();
    if (next === '' || next === target.title) return;
    const result = await useChat.getState().renameConversation(target.id, next);
    if (!result.ok) reportFailure(result.error);
  }
  function onKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.key === 'Enter') {
      event.preventDefault();
      void commit();
    } else if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      finished.current = true;
      onDone();
    }
  }

  return (
    <div className={cx('field flex h-8 min-w-0 items-center rounded-sm px-2', className)}>
      <input
        ref={input}
        value={title}
        maxLength={CONVERSATION_TITLE_MAX}
        aria-label={t('chat.list.renameLabel')}
        data-testid="conversation-rename-input"
        onChange={(event) => setTitle(event.target.value)}
        onKeyDown={onKeyDown}
        // Leaving the field keeps what was typed, like Enter.
        onBlur={onBlur}
        className="h-full min-w-0 flex-1 bg-transparent text-sm text-fg"
      />
    </div>
  );
}

export function DeleteConfirm({
  title,
  onCancel,
  onConfirm,
}: {
  title: string;
  onCancel(): void;
  onConfirm(): void;
}) {
  const cancel = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    cancel.current?.focus();
  }, []);
  return (
    <div
      role="group"
      aria-label={t('chat.list.deleteConfirmLabel', { title })}
      data-testid="conversation-delete-confirm"
      onKeyDown={(event) => {
        if (event.key !== 'Escape') return;
        event.preventDefault();
        event.stopPropagation();
        onCancel();
      }}
      className="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-sm border border-line bg-raised px-3 py-2"
    >
      <p className="min-w-0 flex-1 basis-48 text-sm text-fg-secondary">
        <span className="block truncate font-medium text-fg">{title}</span>
        {t('chat.list.deleteConfirm')}
      </p>
      <div className="ml-auto flex shrink-0 gap-1.5">
        <Button ref={cancel} size="sm" variant="ghost" onClick={onCancel}>
          {t('common.cancel')}
        </Button>
        <Button
          size="sm"
          variant="danger"
          onClick={onConfirm}
          data-testid="conversation-delete-confirm-action"
        >
          {t('chat.list.delete')}
        </Button>
      </div>
    </div>
  );
}

/**
 * The state and the calls of one row. `onChanged` runs after a call the server accepted (the
 * page reads its list again; the chat store has already heard of it).
 */
export function useRowActions(target: RowTarget, onChanged?: (deleted: boolean) => void) {
  const [mode, setMode] = useState<RowMode>('view');
  const menuButton = useRef<HTMLButtonElement>(null);

  const backToView = () => {
    setMode('view');
    // Focus returns to the row's menu, unless the user has already moved on to something else.
    requestAnimationFrame(() => {
      const active = document.activeElement;
      if (active === null || active === document.body) menuButton.current?.focus();
    });
  };
  const run = async (action: Promise<ActionResult>) => {
    const result = await action;
    if (!result.ok) reportFailure(result.error);
    return result.ok;
  };
  async function setArchived(archived: boolean) {
    if (await run(useChat.getState().setArchived(target.id, archived))) onChanged?.(false);
  }
  /**
   * The table is a page of its own: the conversation being deleted is never the one on screen,
   * so there is nowhere to leave (the sidebar list went to `/` after deleting the open one).
   */
  async function remove() {
    const ok = await run(useChat.getState().deleteConversation(target.id));
    if (ok) onChanged?.(true);
    else setMode('view');
  }
  return { mode, setMode, backToView, setArchived, remove, menuButton };
}

export function RowMenu({
  target,
  displayTitle,
  buttonRef,
  onRename,
  onArchive,
  onDelete,
  className,
}: {
  target: RowTarget;
  displayTitle: string;
  buttonRef: RefObject<HTMLButtonElement | null>;
  onRename(): void;
  onArchive(archived: boolean): void;
  onDelete(): void;
  className?: string;
}) {
  return (
    <Menu
      trigger={
        <IconButton
          ref={buttonRef}
          size="sm"
          label={t('chat.list.rowMenu', { title: displayTitle })}
          tooltip={false}
          data-testid="conversation-menu"
          className={cx('pointer-coarse:size-10', className)}
        >
          <Ellipsis aria-hidden="true" />
        </IconButton>
      }
      items={[
        {
          id: 'rename',
          label: t('chat.list.rename'),
          icon: <Pencil aria-hidden="true" />,
          onSelect: onRename,
        },
        {
          id: 'archive',
          label: target.archived ? t('chat.list.unarchive') : t('chat.list.archive'),
          icon: target.archived ? (
            <ArchiveRestore aria-hidden="true" />
          ) : (
            <Archive aria-hidden="true" />
          ),
          onSelect: () => onArchive(!target.archived),
        },
        { separator: true, id: 'separator' },
        {
          id: 'delete',
          label: t('chat.list.delete'),
          icon: <Trash2 aria-hidden="true" />,
          danger: true,
          onSelect: onDelete,
        },
      ]}
    />
  );
}
