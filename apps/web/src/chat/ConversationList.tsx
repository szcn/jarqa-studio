import { CONVERSATION_TITLE_MAX, type Conversation } from '@studio/contracts';
import { Link, useNavigate, useRouter } from '@tanstack/react-router';
import {
  Archive,
  ArchiveRestore,
  ArrowLeft,
  Ellipsis,
  Pencil,
  SquarePen,
  Trash2,
} from 'lucide-react';
import { useEffect, useRef, useState, type KeyboardEvent } from 'react';
import { Button, IconButton, Menu, Skeleton, toast, Tooltip } from '../ds';
import { t } from '../i18n';
import { cx } from '../lib/cx';
import {
  selectConversation,
  selectConversationIds,
  useChat,
  type ActionResult,
  type ChatError,
} from './store';

function reportFailure(error: ChatError) {
  toast({
    tone: 'failure',
    title: t('chat.list.actionFailed'),
    description: t(error.key, error.params),
  });
}

type RowMode = 'view' | 'rename' | 'confirm-delete';
/** How long after opening the rename field a loss of focus is the closing menu's doing. */
const SETTLE_MS = 400;

function RenameField({ conversation, onDone }: { conversation: Conversation; onDone(): void }) {
  const [title, setTitle] = useState(conversation.title);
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
   * its trigger was (in the drawer: to the drawer itself). That is not the user leaving the
   * field, so focus returns here instead of ending the rename.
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
    if (next === '' || next === conversation.title) return;
    const result = await useChat.getState().renameConversation(conversation.id, next);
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
    <div className="field flex h-8 items-center rounded-sm px-2">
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

function ConversationRow({
  conversationId,
  onNavigate,
}: {
  conversationId: string;
  onNavigate?: (() => void) | undefined;
}) {
  const conversation = useChat(selectConversation(conversationId));
  const [mode, setMode] = useState<RowMode>('view');
  const navigate = useNavigate();
  const router = useRouter();
  const cancelDelete = useRef<HTMLButtonElement>(null);
  const menuButton = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (mode === 'confirm-delete') cancelDelete.current?.focus();
  }, [mode]);

  if (conversation === undefined) return null;
  const title = conversation.title || t('chat.untitled');
  const replying = conversation.activeMessageId !== null;
  const archived = conversation.archivedAt !== null;
  // K-374: only an administrator is told an owner, and only of somebody else's conversation.
  const owner = conversation.owner;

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
  async function remove() {
    const open = router.state.location.pathname === `/c/${encodeURIComponent(conversationId)}`;
    const ok = await run(useChat.getState().deleteConversation(conversationId));
    if (ok && open) void navigate({ to: '/', replace: true });
    else if (!ok) setMode('view');
  }

  if (mode === 'rename') {
    return (
      <li data-testid="conversation-row" data-conversation-id={conversationId}>
        <RenameField conversation={conversation} onDone={backToView} />
      </li>
    );
  }

  if (mode === 'confirm-delete') {
    return (
      <li data-testid="conversation-row" data-conversation-id={conversationId}>
        <div
          role="group"
          aria-label={t('chat.list.deleteConfirmLabel', { title })}
          data-testid="conversation-delete-confirm"
          onKeyDown={(event) => {
            if (event.key !== 'Escape') return;
            event.preventDefault();
            event.stopPropagation();
            backToView();
          }}
          className="flex flex-col gap-2 rounded-sm border border-line bg-raised p-2"
        >
          <p className="truncate text-sm font-medium text-fg">{title}</p>
          <p className="text-xs text-fg-secondary">{t('chat.list.deleteConfirm')}</p>
          <div className="flex justify-end gap-1.5">
            <Button ref={cancelDelete} size="sm" variant="ghost" onClick={backToView}>
              {t('common.cancel')}
            </Button>
            <Button
              size="sm"
              variant="danger"
              onClick={() => void remove()}
              data-testid="conversation-delete-confirm-action"
            >
              {t('chat.list.delete')}
            </Button>
          </div>
        </div>
      </li>
    );
  }

  return (
    <li
      className="group/row relative"
      data-testid="conversation-row"
      data-conversation-id={conversationId}
    >
      <Link
        to="/c/$conversationId"
        params={{ conversationId }}
        onClick={onNavigate}
        data-testid="conversation-link"
        className={cx(
          'flex h-8 items-center gap-2 rounded-sm pr-8 pl-2.5 text-sm text-fg-secondary transition-colors motion-fast pointer-coarse:h-10 pointer-coarse:pr-11',
          'hover:bg-hover hover:text-fg',
          'data-[status=active]:bg-raised data-[status=active]:font-medium data-[status=active]:text-fg',
        )}
      >
        {replying ? (
          <span
            aria-hidden="true"
            data-testid="conversation-replying"
            className="size-1.5 shrink-0 rounded-full bg-ai animate-[ds-pulse_1.4s_ease-in-out_infinite]"
          />
        ) : null}
        <span className="truncate">{title}</span>
        {replying ? <span className="sr-only">, {t('chat.list.replying')}</span> : null}
        {owner ? (
          <span
            className="ml-auto max-w-20 shrink-0 truncate text-xs text-fg-muted"
            data-testid="conversation-owner"
            title={t('chat.list.ownedBy', { name: owner.name })}
          >
            <span className="sr-only">, {t('chat.list.ownedBy', { name: owner.name })}</span>
            <span aria-hidden="true">{owner.name}</span>
          </span>
        ) : null}
      </Link>
      {owner ? null : (
        <Menu
          trigger={
            <IconButton
              ref={menuButton}
              size="sm"
              label={t('chat.list.rowMenu', { title })}
              tooltip={false}
              data-testid="conversation-menu"
              className="absolute top-0.5 right-0.5 opacity-0 group-focus-within/row:opacity-100 group-hover/row:opacity-100 data-popup-open:opacity-100 pointer-coarse:top-0 pointer-coarse:size-10 pointer-coarse:opacity-100"
            >
              <Ellipsis aria-hidden="true" />
            </IconButton>
          }
          items={[
            {
              id: 'rename',
              label: t('chat.list.rename'),
              icon: <Pencil aria-hidden="true" />,
              onSelect: () => setMode('rename'),
            },
            {
              id: 'archive',
              label: archived ? t('chat.list.unarchive') : t('chat.list.archive'),
              icon: archived ? (
                <ArchiveRestore aria-hidden="true" />
              ) : (
                <Archive aria-hidden="true" />
              ),
              onSelect: () => void run(useChat.getState().setArchived(conversationId, !archived)),
            },
            { separator: true, id: 'separator' },
            {
              id: 'delete',
              label: t('chat.list.delete'),
              icon: <Trash2 aria-hidden="true" />,
              danger: true,
              onSelect: () => setMode('confirm-delete'),
            },
          ]}
        />
      )}
    </li>
  );
}

export interface ConversationListProps {
  /** The collapsed sidebar shows only the new-conversation control. */
  collapsed: boolean;
  /** Called after a link is activated (closes the mobile drawer). */
  onNavigate?: (() => void) | undefined;
}

/** The sidebar's conversations: start a new one, reopen, rename, archive or delete an old one. */
export function ConversationList({ collapsed, onNavigate }: ConversationListProps) {
  const ids = useChat(selectConversationIds);
  const filter = useChat((state) => state.list.filter);
  const status = useChat((state) => state.list.status);
  const hasMore = useChat((state) => state.list.nextCursor !== null);
  const loadingMore = useChat((state) => state.list.loadingMore);
  const error = useChat((state) => state.list.error);
  const archived = filter === 'archived';

  useEffect(() => {
    if (useChat.getState().list.status === 'idle') void useChat.getState().loadConversations();
  }, []);

  const newChat = (
    <Tooltip content={t('chat.newChat')} side="right" disabled={!collapsed}>
      <Link
        to="/"
        onClick={onNavigate}
        data-testid="new-chat"
        className="flex h-8 items-center gap-2.5 rounded-sm px-2.5 text-sm text-fg-secondary transition-colors motion-fast hover:bg-hover hover:text-fg pointer-coarse:h-10"
      >
        <SquarePen className="size-4 shrink-0" aria-hidden="true" />
        <span className={collapsed ? 'sr-only' : 'truncate'}>{t('chat.newChat')}</span>
      </Link>
    </Tooltip>
  );

  if (collapsed) return <div className="flex flex-col">{newChat}</div>;

  return (
    <section
      aria-labelledby="nav-conversations-heading"
      data-testid="conversation-list"
      data-filter={filter}
      className="flex min-h-24 flex-1 flex-col gap-0.5"
    >
      {newChat}
      <div className="flex min-h-7 items-center justify-between gap-2 pt-1 pr-0.5 pl-2.5">
        <h2 id="nav-conversations-heading" className="kicker">
          {archived ? t('chat.list.archived') : t('nav.conversations')}
        </h2>
        <IconButton
          size="sm"
          label={archived ? t('chat.list.showActive') : t('chat.list.showArchived')}
          tooltipSide="right"
          onClick={() => void useChat.getState().setListFilter(archived ? 'active' : 'archived')}
          data-testid="conversation-filter"
          className="size-6 pointer-coarse:size-10"
        >
          {archived ? <ArrowLeft aria-hidden="true" /> : <Archive aria-hidden="true" />}
        </IconButton>
      </div>

      <div className="-mr-2 flex min-h-0 flex-1 flex-col gap-0.5 overflow-y-auto pr-2">
        {status === 'loading' && ids.length === 0 ? (
          <div
            className="flex flex-col gap-2 px-2.5 py-2"
            role="status"
            aria-label={t('common.loading')}
          >
            <Skeleton className="h-3 w-4/5" />
            <Skeleton className="h-3 w-3/5" />
            <Skeleton className="h-3 w-2/3" />
          </div>
        ) : status === 'error' ? (
          <div className="flex flex-col items-start gap-1.5 px-2.5 py-1.5" role="alert">
            <p className="text-xs text-fg-secondary">{t('chat.list.loadError')}</p>
            <Button size="sm" onClick={() => void useChat.getState().loadConversations()}>
              {t('common.retry')}
            </Button>
          </div>
        ) : ids.length === 0 && status === 'ready' ? (
          <p className="px-2.5 py-1.5 text-xs text-fg-muted" data-testid="conversation-list-empty">
            {archived ? t('chat.list.emptyArchived') : t('chat.list.empty')}
          </p>
        ) : (
          <ul className="flex flex-col gap-0.5">
            {ids.map((id) => (
              <ConversationRow key={id} conversationId={id} onNavigate={onNavigate} />
            ))}
          </ul>
        )}
        {hasMore && status === 'ready' ? (
          <Button
            size="sm"
            variant="ghost"
            loading={loadingMore}
            onClick={() => void useChat.getState().loadMoreConversations()}
            data-testid="conversation-load-more"
            className="mt-1 self-start"
          >
            {t('chat.list.loadMore')}
          </Button>
        ) : null}
        {error && status === 'ready' ? (
          <p className="px-2.5 text-xs text-failure" role="alert">
            {t(error.key, error.params)}
          </p>
        ) : null}
      </div>
    </section>
  );
}
