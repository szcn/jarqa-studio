import type { Conversation, ConversationListItem } from '@studio/contracts';
import { Link, useLocation } from '@tanstack/react-router';
import { useEffect, useMemo } from 'react';
import { useChat } from '../chat/store';
import { Tooltip } from '../ds';
import { t } from '../i18n';
import { cx } from '../lib/cx';
import { formatNumber } from '../lib/format';
import { chatsNavItem, navItemForPath, recentChatNavId, startNavItem } from '../shell/navigation';
import { ChatStatus, ChatTime, ReplyingMark } from './ChatStatus';
import { RECENT_CHATS, useRecentChats } from './queries';

export interface RecentChat {
  id: string;
  title: string;
  updatedAt: string;
  replying: boolean;
  /** Read from the server; undefined until then (a conversation that has just appeared). */
  summary: ConversationListItem['summary'];
}

const later = (a: string, b: string) => (Date.parse(b) > Date.parse(a) ? b : a);

/**
 * The person's own last conversations. The server names them (`scope=mine`) and says what only
 * it knows (last run, open question); the chat store says what they are right now: a new
 * conversation, a new title, a reply in progress and the order are on screen before the next
 * read. In the store only somebody else's conversation carries an `owner` (an administrator's
 * view), so those are left out. An archived conversation is not a recent one.
 */
export function recentChats(
  listed: readonly ConversationListItem[],
  conversations: Readonly<Record<string, Conversation>>,
  count: number = RECENT_CHATS,
): RecentChat[] {
  const rows = new Map<string, RecentChat & { archived: boolean }>();
  for (const item of listed) {
    const local = conversations[item.id];
    const now = local ?? item;
    rows.set(item.id, {
      id: item.id,
      title: now.title,
      updatedAt: local ? later(item.updatedAt, local.updatedAt) : item.updatedAt,
      replying: now.activeMessageId !== null,
      archived: now.archivedAt !== null,
      summary: item.summary,
    });
  }
  for (const local of Object.values(conversations)) {
    if (rows.has(local.id) || local.owner !== undefined) continue;
    rows.set(local.id, {
      id: local.id,
      title: local.title,
      updatedAt: local.updatedAt,
      replying: local.activeMessageId !== null,
      archived: local.archivedAt !== null,
      summary: undefined,
    });
  }
  return [...rows.values()]
    .filter((row) => !row.archived)
    .sort(
      (a, b) =>
        Date.parse(b.updatedAt) - Date.parse(a.updatedAt) ||
        (a.id < b.id ? 1 : a.id > b.id ? -1 : 0),
    )
    .slice(0, count)
    .map(({ archived: _archived, ...row }) => row);
}

/** The brand rule on the sidebar edge that marks the active entry. */
const marker =
  'absolute top-2 -left-2 h-4 w-0.5 rounded-full bg-brand opacity-0 transition-opacity motion-fast group-data-[active=true]:opacity-100';

export interface SidebarChatsProps {
  /** The collapsed sidebar shows the new-conversation control and the way to the table. */
  collapsed: boolean;
  /** Called after a link is activated (closes the mobile drawer). */
  onNavigate?: (() => void) | undefined;
}

/**
 * K-450 (design 9): the conversations in the sidebar. "Yeni sohbet", the person's own last
 * three (title, state, time; live), then "Tüm sohbetler" with the number of own conversations.
 * The long list, its archive and its paging are the table's (`/chats`). An open conversation
 * that is not among the three marks "Tüm sohbetler".
 *
 * K-468, the owner's words of 1 Jan 2027: "Yeni sohbet" is also the entry of the start page (it
 * was a second entry, "Skill Mode", to the same address): one entry with the name of the button and
 * the icon of the mode, drawn as JARQA draws its "Yeni koşu". And each of the last conversations
 * stands in a box, as design 9 draws its "son sohbet".
 */
export function SidebarChats({ collapsed, onNavigate }: SidebarChatsProps) {
  const pathname = useLocation({ select: (location) => location.pathname });
  const recent = useRecentChats();
  const conversations = useChat((state) => state.conversations);
  const listed = recent.data?.items;
  const rows = useMemo(() => recentChats(listed ?? [], conversations), [listed, conversations]);
  const total = recent.data?.total;

  // The chat store's own list: the start page's "Şu an çalışıyor" and the rows above read it.
  useEffect(() => {
    if (useChat.getState().list.status === 'idle') void useChat.getState().loadConversations();
  }, []);

  const activeId = navItemForPath(
    pathname,
    rows.map((row) => row.id),
  )?.id;
  const allActive = activeId === chatsNavItem.id;
  const AllIcon = chatsNavItem.icon;

  const StartIcon = startNavItem.icon;
  const newChat = (
    <Tooltip content={t('chat.newChat')} side="right" disabled={!collapsed}>
      <Link
        to="/"
        // The start page itself; a conversation under it is not "here".
        activeOptions={{ exact: true, includeSearch: false }}
        onClick={onNavigate}
        data-testid="new-chat"
        className={cx(
          // The start entry: 9 px / 10 px padding, 8 px gap and radius, 14 px semibold on the soft
          // brand fill, the brand border on its own page.
          'flex items-center rounded-sm border border-nav-new-line bg-nav-new py-[9px] text-base leading-[1.55] font-semibold text-fg transition-colors motion-fast',
          'hover:bg-nav-new-hover data-[status=active]:border-brand',
          collapsed ? 'justify-center px-0' : 'gap-2 px-2.5',
        )}
      >
        <StartIcon className="size-4 shrink-0 text-brand" aria-hidden="true" />
        <span className={collapsed ? 'sr-only' : 'flex-[1_0_auto] whitespace-nowrap'}>
          {t('chat.newChat')}
        </span>
      </Link>
    </Tooltip>
  );

  const all = (
    <Tooltip content={chatsNavItem.label()} side="right" disabled={!collapsed}>
      <Link
        to="/chats"
        onClick={onNavigate}
        data-testid="nav-chats"
        data-active={allActive ? 'true' : 'false'}
        // On the table itself the router says "page"; with a conversation open it is its place.
        aria-current={allActive && pathname !== chatsNavItem.to ? 'true' : undefined}
        className={cx(
          'group relative flex h-8 items-center gap-2.5 rounded-sm px-2.5 text-base text-fg-secondary transition-colors motion-fast',
          'hover:bg-hover hover:text-fg',
          'data-[active=true]:bg-raised data-[active=true]:font-medium data-[active=true]:text-fg',
        )}
      >
        <span aria-hidden="true" className={marker} />
        <AllIcon className="size-4 shrink-0" aria-hidden="true" />
        <span className={collapsed ? 'sr-only' : 'min-w-0 flex-1 truncate'}>
          {chatsNavItem.label()}
        </span>
        {total !== undefined ? (
          <>
            <span
              aria-hidden="true"
              data-testid="chats-total"
              className={
                collapsed
                  ? 'sr-only'
                  : 'shrink-0 rounded-full bg-neutral-soft px-1.5 font-mono text-2xs leading-4.5 text-fg-secondary'
              }
            >
              {formatNumber(total)}
            </span>
            <span className="sr-only">, {t('chats.count', { count: formatNumber(total) })}</span>
          </>
        ) : null}
      </Link>
    </Tooltip>
  );

  if (collapsed)
    return (
      <div className="flex flex-col gap-0.5" data-testid="sidebar-chats">
        <div className="pb-2">{newChat}</div>
        {all}
      </div>
    );

  return (
    <section
      aria-labelledby={rows.length > 0 ? 'nav-recent-heading' : undefined}
      aria-label={rows.length > 0 ? undefined : t('nav.conversations')}
      data-testid="sidebar-chats"
      className="flex flex-col gap-0.5"
    >
      <div className="pb-2">{newChat}</div>
      {rows.length > 0 ? (
        <>
          <div className="flex h-7 items-end px-2.5 pb-1">
            <h2 id="nav-recent-heading" className="kicker">
              {t('chats.recent')}
            </h2>
          </div>
          <ul className="flex flex-col gap-1.5 pb-1.5" data-testid="recent-chats">
            {rows.map((row) => (
              <li key={row.id}>
                <Link
                  to="/c/$conversationId"
                  params={{ conversationId: row.id }}
                  onClick={onNavigate}
                  data-testid="recent-chat"
                  data-conversation-id={row.id}
                  data-active={activeId === recentChatNavId(row.id) ? 'true' : 'false'}
                  className={cx(
                    // Design 9: a box on the page's own surface, 10 px inside, the title on up
                    // to two lines, then the state and the time side by side.
                    'group relative flex flex-col gap-1.5 rounded-sm border border-line bg-canvas p-2.5 text-fg-secondary transition-colors motion-fast',
                    'hover:bg-hover hover:text-fg',
                    'data-[active=true]:border-line-strong data-[active=true]:bg-raised data-[active=true]:text-fg',
                  )}
                >
                  {/* One pixel further out than a row's: the box has a border. */}
                  <span aria-hidden="true" className={cx(marker, 'top-3 -left-2.25')} />
                  <span className="flex min-w-0 items-start gap-2">
                    {row.replying ? <ReplyingMark className="mt-1.5" /> : null}
                    <span
                      className="line-clamp-2 min-w-0 text-sm leading-4.5 font-medium break-words text-fg"
                      data-testid="recent-chat-title"
                    >
                      {row.title || t('chat.untitled')}
                    </span>
                  </span>
                  <span className="flex min-h-5 items-center gap-2">
                    <ChatStatus summary={row.summary} />
                    <ChatTime
                      value={row.updatedAt}
                      className="shrink-0 font-mono text-2xs text-fg-muted"
                    />
                  </span>
                </Link>
              </li>
            ))}
          </ul>
        </>
      ) : null}
      {all}
    </section>
  );
}
