import type { WorkspaceDraft } from '@studio/contracts';
import { Link } from '@tanstack/react-router';
import { ArrowDown } from 'lucide-react';
import {
  Fragment,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
} from 'react';
import { useConversationWorkspace } from '../api/definitionQueries';
import { Button, Skeleton, Spinner } from '../ds';
import { t, type MessageKey } from '../i18n';
import { cx } from '../lib/cx';
import { AgentNamesProvider } from './agentNames';
import { useDeviceWait } from './deviceWait';
import { chatErrorText, pointsAtMcpKey } from './errorText';
import { JiraThreadItem, useJiraThread } from './jira/JiraThread';
import { jiraAnchors } from './jira/store';
import { MessageItem } from './MessageItem';
import { DraftRefCard } from './parts/DraftRefPart';
import { HandoffNote } from './parts/HandoffNote';
import { SelectionStatus } from './parts/SelectionStatus';
import {
  INITIAL_SCROLL_LOCK,
  isJumpToEndKey,
  isNearBottom,
  listChange,
  readingAnchor,
  scrollLockReducer,
  scrollTopAfterPrepend,
  scrollTopKeepingAnchor,
  STICK_THRESHOLD_PX,
} from './scroll';
import {
  parseAgentChanges,
  selectAgentChanges,
  selectMessageIds,
  selectMessageStatus,
  selectPendingSend,
  selectReferencedDraftIds,
  useChat,
  type PendingSend,
} from './store';

const time = (timestamp: string) => Date.parse(timestamp);

/**
 * Where a draft's card stands in the conversation when no reply shows it as a part: after the
 * message whose tool call last wrote it (`WorkspaceDraft.messageId`). A task selection is asked
 * for outside any reply and has no such message (null), like a draft made over REST: it stands
 * after the last message that existed when it was last written (`updatedAt`). Null: before
 * every loaded message.
 */
export function draftAnchor(
  draft: Pick<WorkspaceDraft, 'updatedAt'> & { messageId?: string | null },
  ids: readonly string[],
  createdAt: (id: string) => string | undefined,
): string | null {
  if (draft.messageId !== null && draft.messageId !== undefined && ids.includes(draft.messageId))
    return draft.messageId;
  let anchor: string | null = null;
  for (const id of ids) {
    const created = createdAt(id);
    if (created === undefined || time(created) > time(draft.updatedAt)) break;
    anchor = id;
  }
  return anchor;
}

/**
 * The drafts of a conversation that are drawn as cards of their own, by the message they stand
 * after (`''`: before every message). A draft a loaded reply already shows (`draft_ref` part)
 * is left to that reply; a discarded one is not shown. A draft whose message is on an older
 * page that is not loaded waits for that page.
 */
export function standaloneDrafts(
  drafts: readonly WorkspaceDraft[],
  ids: readonly string[],
  referenced: ReadonlySet<string>,
  createdAt: (id: string) => string | undefined,
  hasMore: boolean,
): Map<string, WorkspaceDraft[]> {
  const cards = new Map<string, WorkspaceDraft[]>();
  for (const draft of drafts) {
    if (draft.status === 'discarded' || referenced.has(draft.id)) continue;
    if (hasMore && draft.messageId !== null && !ids.includes(draft.messageId)) continue;
    const anchor = draftAnchor(draft, ids, createdAt) ?? '';
    cards.set(anchor, [...(cards.get(anchor) ?? []), draft]);
  }
  return cards;
}

const ANNOUNCE: Partial<Record<string, MessageKey>> = {
  completed: 'chat.announce.completed',
  cancelled: 'chat.announce.cancelled',
  failed: 'chat.announce.failed',
  interrupted: 'chat.announce.interrupted',
};

/** A message the server has not confirmed yet, drawn where it will be once it is. */
function PendingMessage({
  pending,
  onRetry,
  onDiscard,
}: {
  pending: PendingSend;
  onRetry(): void;
  onDiscard(): void;
}) {
  const failed = pending.status === 'failed';
  // K-391: a first message the device bridge refused is sent again when the device is ready.
  const wait = useDeviceWait(pending, onRetry);
  return (
    <li
      data-testid="pending-send"
      data-status={pending.status}
      className="flex min-w-0 flex-col gap-1.5"
    >
      <span className="sr-only">{t('chat.roleUser')}: </span>
      <div
        className={cx(
          'ml-auto max-w-[85%] rounded-lg border bg-raised px-3.5 py-2 text-base break-words whitespace-pre-wrap',
          failed ? 'border-failure text-fg' : 'border-line-subtle text-fg-secondary',
        )}
      >
        {pending.text}
      </div>
      {failed ? (
        <div
          role="alert"
          className="flex flex-wrap items-center justify-end gap-x-2 gap-y-1 text-xs text-fg-secondary"
        >
          <span>
            <span className="font-medium text-failure">{t('chat.pending.failed')}</span>
            {pending.error ? (
              <span data-testid="pending-reason"> · {chatErrorText(pending.error)}</span>
            ) : null}
          </span>
          {/* K-379: the bridge's sentence names the "MCP anahtarım" screen; this is the way there. */}
          {pending.error && pointsAtMcpKey(pending.error) ? (
            <Link
              to="/settings"
              data-testid="pending-open-settings"
              className="shrink-0 text-fg underline decoration-line-strong underline-offset-2 hover:decoration-fg"
            >
              {t('chat.pending.openMcpKey')}
            </Link>
          ) : null}
          <span className="flex items-center gap-1">
            <Button size="sm" onClick={onRetry} data-testid="pending-retry">
              {t('common.retry')}
            </Button>
            <Button size="sm" variant="ghost" onClick={onDiscard} data-testid="pending-discard">
              {t('chat.pending.discard')}
            </Button>
          </span>
        </div>
      ) : (
        <p className="flex items-center justify-end gap-1.5 text-xs text-fg-muted" role="status">
          <Spinner className="size-3" />
          {t('chat.pending.sending')}
        </p>
      )}
      {wait.offered ? (
        <label className="ml-auto inline-flex items-center gap-1.5 text-xs text-fg-body">
          <input
            type="checkbox"
            className="size-3.5 shrink-0 accent-brand"
            checked={wait.on}
            onChange={(event) => wait.setOn(event.target.checked)}
            data-testid="pending-device-wait"
          />
          {t('chat.pending.waitDevice')}
        </label>
      ) : null}
      {/* Always in the page while the card is, so a screen reader hears the line when it comes. */}
      <p
        aria-live="polite"
        data-testid="pending-device-wait-status"
        data-state={wait.waiting ? 'waiting' : wait.gaveUp ? 'stopped' : 'idle'}
        className="flex items-center justify-end gap-1.5 text-xs text-fg-muted empty:hidden"
      >
        {wait.waiting ? (
          <>
            <Spinner className="size-3" />
            {t('chat.pending.waitingDevice')}
          </>
        ) : wait.gaveUp ? (
          t('chat.pending.waitStopped')
        ) : null}
      </p>
    </li>
  );
}

function ListSkeleton() {
  return (
    <div className="flex flex-col gap-6" role="status" aria-label={t('common.loading')}>
      <Skeleton className="ml-auto h-9 w-2/5 rounded-lg" />
      <div className="flex flex-col gap-2">
        <Skeleton className="h-3 w-full" />
        <Skeleton className="h-3 w-11/12" />
        <Skeleton className="h-3 w-3/5" />
      </div>
    </div>
  );
}

export interface MessageListProps {
  /** The open conversation; null on the new-conversation screen (only a pending send shows). */
  conversationId: string | null;
  onRetryPending(): void;
  onDiscardPending(): void;
  className?: string;
}

/**
 * The reading column of a conversation and its scrolling. While the reader is within 80px of
 * the end the view follows new content; scrolling up locks it and offers a way back.
 */
export function MessageList({
  conversationId,
  onRetryPending,
  onDiscardPending,
  className,
}: MessageListProps) {
  const ids = useChat(selectMessageIds);
  const status = useChat((state) => state.detail.status);
  const hasMore = useChat((state) => state.detail.hasMore);
  const loadingOlder = useChat((state) => state.detail.loadingOlder);
  const pending = useChat(selectPendingSend(conversationId));
  const lastId = ids.at(-1);
  const lastStatus = useChat(selectMessageStatus(lastId ?? ''));
  const agentChanges = useChat(selectAgentChanges);
  const changes = useMemo(() => parseAgentChanges(agentChanges), [agentChanges]);
  const lastChangeId = [...changes.keys()].at(-1);
  const workspace = useConversationWorkspace(conversationId);
  const referencedDrafts = useChat(selectReferencedDraftIds);
  const draftCards = useMemo(
    () =>
      standaloneDrafts(
        workspace.data?.drafts ?? [],
        ids,
        new Set(referencedDrafts === '' ? [] : referencedDrafts.split('|')),
        (id) => useChat.getState().messages[id]?.createdAt,
        hasMore,
      ),
    [workspace.data, ids, referencedDrafts, hasMore],
  );
  // Jira reads and focus changes stand among the messages where they happened, not after all
  // of them: a later message or reply comes after the card.
  const jira = useJiraThread(conversationId);
  const jiraCards = useMemo(
    () => jiraAnchors(jira.entries, ids, (id) => useChat.getState().messages[id]?.createdAt),
    [jira.entries, ids],
  );
  const cardsAfter = (anchor: string) => (
    <>
      {draftCards.get(anchor)?.map((draft) => (
        <li
          key={`draft:${draft.id}`}
          className="py-1.5"
          data-testid={draft.kind === 'selection' ? 'selection-draft' : 'standalone-draft'}
        >
          <DraftRefCard draftId={draft.id} kind={draft.kind} />
        </li>
      ))}
      {jiraCards.get(anchor)?.map((entry) => (
        <JiraThreadItem key={entry.key} entry={entry} focusReadId={jira.focusReadId} />
      ))}
    </>
  );

  const scroller = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const sentinel = useRef<HTMLDivElement>(null);
  const [lock, dispatch] = useReducer(scrollLockReducer, INITIAL_SCROLL_LOCK);
  const pinned = useRef(true);
  pinned.current = lock.pinned;
  /**
   * Whether growing content (a streaming reply) pulls the view down with it. Unlike `pinned`
   * this follows the reader's hand at once: the first upward movement lets go, even inside
   * the 80px zone, or a fast stream would drag a slow scroll back down every frame.
   */
  const following = useRef(true);
  const lastTop = useRef(0);
  /** What the last layout pass saw, to tell appended from prepended and to keep the place. */
  const seen = useRef<{ conversationId: string | null; ids: readonly string[]; height: number }>({
    conversationId: null,
    ids: [],
    height: 0,
  });

  const toBottom = useCallback(() => {
    const element = scroller.current;
    if (!element) return;
    element.scrollTop = element.scrollHeight;
    lastTop.current = element.scrollTop;
    following.current = true;
  }, []);
  const jump = useCallback(() => {
    dispatch({ type: 'jump' });
    toBottom();
  }, [toBottom]);

  // New and removed messages, an older page, another conversation.
  useLayoutEffect(() => {
    const element = scroller.current;
    if (!element) return;
    const previous = seen.current;
    if (previous.conversationId !== conversationId || previous.ids.length === 0) {
      // A conversation opens at its end.
      dispatch({ type: 'jump' });
      toBottom();
    } else {
      const change = listChange(previous.ids, ids);
      if (change.prepended > 0) {
        element.scrollTop = scrollTopAfterPrepend(
          element.scrollTop,
          previous.height,
          element.scrollHeight,
        );
        lastTop.current = element.scrollTop;
      }
      if (change.appended > 0) {
        const own = ids
          .slice(-change.appended)
          .some((id) => useChat.getState().messages[id]?.role === 'user');
        dispatch({ type: 'appended', count: change.appended, own });
        if (own || pinned.current) toBottom();
      }
    }
    seen.current = { conversationId, ids, height: element.scrollHeight };
  }, [conversationId, ids, toBottom]);

  // The reader's own message always brings the view down, also before the server confirms it.
  const pendingId = pending?.clientRequestId;
  useLayoutEffect(() => {
    if (pendingId !== undefined) jump();
  }, [pendingId, jump]);

  /**
   * #155: what the reader was looking at while not following, kept as each scroll settles.
   * The list opts out of the browser's own scroll anchoring (it keeps its place for older pages
   * itself), so a reflow (a side panel opening narrows the column) would otherwise move the
   * text away under the reader.
   */
  const anchor = useRef<{ item: Element; offset: number } | null>(null);
  const keepAnchor = useCallback(() => {
    const root = scroller.current;
    const list = content.current;
    if (!root || !list || following.current) {
      anchor.current = null;
      return;
    }
    anchor.current = readingAnchor(
      Array.from(list.querySelectorAll(':scope > ol > li')),
      root.getBoundingClientRect().top,
      (item) => item.getBoundingClientRect(),
    );
  }, []);

  // Content that grows without the list changing: a streaming reply, Markdown that finished
  // loading, a code block that got its colours, a narrower or wider column.
  useEffect(() => {
    const element = content.current;
    if (!element || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => {
      const root = scroller.current;
      if (following.current) toBottom();
      else if (root && anchor.current?.item.isConnected) {
        const offsetNow =
          anchor.current.item.getBoundingClientRect().top - root.getBoundingClientRect().top;
        if (Math.abs(offsetNow - anchor.current.offset) >= 1) {
          root.scrollTop = scrollTopKeepingAnchor(root.scrollTop, anchor.current.offset, offsetNow);
          lastTop.current = root.scrollTop;
        }
      }
      if (root) seen.current.height = root.scrollHeight;
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, [toBottom]);

  // Where the reader is: a sentinel at the end, watched with an 80px margin.
  useEffect(() => {
    const root = scroller.current;
    const target = sentinel.current;
    if (!root || !target) return;
    const observed = typeof IntersectionObserver !== 'undefined';
    let frame = 0;
    const onScroll = () => {
      const top = root.scrollTop;
      if (top < lastTop.current - 1) following.current = false;
      else if (top > lastTop.current && isNearBottom(root)) following.current = true;
      lastTop.current = top;
      // Once a frame at most: the anchor is read from the layout.
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(keepAnchor);
      if (!observed) dispatch({ type: 'viewport', nearBottom: isNearBottom(root) });
    };
    root.addEventListener('scroll', onScroll, { passive: true });
    if (!observed)
      return () => {
        cancelAnimationFrame(frame);
        root.removeEventListener('scroll', onScroll);
      };
    const observer = new IntersectionObserver(
      (entries) => {
        const entry = entries.at(-1);
        if (entry) dispatch({ type: 'viewport', nearBottom: entry.isIntersecting });
      },
      { root, rootMargin: `0px 0px ${STICK_THRESHOLD_PX}px 0px` },
    );
    observer.observe(target);
    return () => {
      cancelAnimationFrame(frame);
      observer.disconnect();
      root.removeEventListener('scroll', onScroll);
    };
  }, [keepAnchor]);

  useEffect(() => {
    if (conversationId === null) return;
    function onKeyDown(event: KeyboardEvent) {
      if (event.defaultPrevented) return;
      const target = event.target;
      const inFilledTextField =
        (target instanceof HTMLTextAreaElement || target instanceof HTMLInputElement) &&
        target.value !== '';
      if (!isJumpToEndKey(event, inFilledTextField)) return;
      if (document.querySelector('[role="dialog"],[role="menu"],[role="listbox"]')) return;
      event.preventDefault();
      jump();
    }
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [conversationId, jump]);

  // Screen readers hear that a reply ended and how, never its tokens.
  const [announcement, setAnnouncement] = useState('');
  const watched = useRef<{ id: string | undefined; status: string | undefined }>({
    id: undefined,
    status: undefined,
  });
  useEffect(() => {
    const previous = watched.current;
    watched.current = { id: lastId, status: lastStatus };
    if (previous.id !== lastId || previous.status !== 'streaming' || lastStatus === 'streaming') {
      return;
    }
    const key = lastStatus === undefined ? undefined : ANNOUNCE[lastStatus];
    if (key) setAnnouncement(t(key));
  }, [lastId, lastStatus]);
  useEffect(() => setAnnouncement(''), [conversationId]);

  const ready = conversationId !== null && status === 'ready';

  return (
    <AgentNamesProvider>
      <div className={cx('relative flex min-h-0 flex-col', className)}>
        <div
          ref={scroller}
          data-testid="message-scroller"
          data-pinned={lock.pinned ? 'true' : 'false'}
          // The list keeps its own place when older messages are added (see the layout effect).
          className="flex min-h-0 flex-1 flex-col overflow-x-hidden overflow-y-auto [overflow-anchor:none]"
        >
          <div
            ref={content}
            className={cx(
              'mx-auto mt-auto flex w-full max-w-(--layout-content-w) flex-col gap-1 px-4 @2xl:px-6',
              (conversationId !== null || pending) && 'pt-6 pb-4',
            )}
          >
            {conversationId !== null && status === 'loading' ? <ListSkeleton /> : null}
            {ready && hasMore ? (
              <div className="flex justify-center">
                <Button
                  size="sm"
                  variant="ghost"
                  loading={loadingOlder}
                  onClick={() => void useChat.getState().loadOlderMessages()}
                  data-testid="load-older"
                >
                  {t('chat.loadOlder')}
                </Button>
              </div>
            ) : null}
            {ready || pending ? (
              <ol
                aria-label={t('chat.messagesLabel')}
                className="flex flex-col gap-1"
                data-testid="message-list"
              >
                {ready ? cardsAfter('') : null}
                {ready
                  ? ids.map((id) => (
                      <Fragment key={id}>
                        <MessageItem messageId={id} isLast={id === lastId} />
                        {changes.has(id) && conversationId !== null ? (
                          <HandoffNote
                            conversationId={conversationId}
                            messageId={id}
                            toAgentId={changes.get(id) ?? null}
                            latest={id === lastChangeId}
                          />
                        ) : null}
                        {cardsAfter(id)}
                      </Fragment>
                    ))
                  : null}
                {ready && conversationId !== null ? (
                  <SelectionStatus conversationId={conversationId} />
                ) : null}
                {pending ? (
                  <PendingMessage
                    // A new send is a new card: its wait starts over (K-391).
                    key={pending.clientRequestId}
                    pending={pending}
                    onRetry={onRetryPending}
                    onDiscard={onDiscardPending}
                  />
                ) : null}
              </ol>
            ) : null}
          </div>
          <div ref={sentinel} aria-hidden="true" className="h-px" />
        </div>

        {ready && !lock.pinned ? (
          <div className="pointer-events-none absolute inset-x-0 bottom-3 z-sticky flex justify-center px-4">
            <button
              type="button"
              onClick={jump}
              data-testid="jump-to-latest"
              data-unseen={lock.unseen}
              className="pointer-events-auto inline-flex h-8 items-center gap-1.5 rounded-full border border-line-strong bg-raised pr-3.5 pl-3 text-xs font-medium text-fg shadow-popup transition-colors motion-fast hover:bg-hover pointer-coarse:h-10"
            >
              <ArrowDown className="size-3.5" aria-hidden="true" />
              {lock.unseen > 0
                ? t('chat.jumpToLatestNew', { count: lock.unseen })
                : t('chat.jumpToLatest')}
            </button>
          </div>
        ) : null}

        <p className="sr-only" role="status" aria-live="polite" data-testid="chat-announcer">
          {announcement}
        </p>
      </div>
    </AgentNamesProvider>
  );
}
