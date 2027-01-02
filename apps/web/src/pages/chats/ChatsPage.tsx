import type { Conversation, ConversationListItem } from '@studio/contracts';
import { Link, useNavigate } from '@tanstack/react-router';
import { MessagesSquare, SearchX } from 'lucide-react';
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FocusEvent,
  type MouseEvent,
} from 'react';
import { readFailureText } from '../../api/readFailure';
import { useChat } from '../../chat/store';
import { ChatStatus, ChatTime, NoValue, ReplyingMark } from '../../chats/ChatStatus';
import {
  CHATS_VIEWS,
  chatsFilterKey,
  chatsListParams,
  countOfAll,
  DEFAULT_CHATS_FILTER,
  isNarrowed,
  seesOthersConversations,
  type ChatsFilter,
  type ChatsScope,
  type ChatsView,
} from '../../chats/model';
import { chatsKeys, useChatsCounts, useChatsTable } from '../../chats/queries';
import {
  DeleteConfirm,
  RenameField,
  RowMenu,
  useRowActions,
  type RowTarget,
} from '../../chats/RowActions';
import { useChatsFilter } from '../../chats/useChatsFilter';
import { queryClient } from '../../api/queries';
import { isOnline } from '../../connection/machine';
import { useConnection } from '../../connection/monitor';
import { useDeploymentFacts } from '../../deploy/useDeploymentFacts';
import {
  Button,
  buttonClass,
  Chip,
  ChipGroup,
  EmptyState,
  ErrorState,
  SearchField,
  Segmented,
  Skeleton,
} from '../../ds';
import { t } from '../../i18n';
import { cx } from '../../lib/cx';
import { formatNumber } from '../../lib/format';
import { platformLabel } from '../../reports/view/model';

/** How long typing rests before the search goes to the address (and to the server). */
export const CHATS_SEARCH_DEBOUNCE_MS = 300;

const SCOPES: readonly ChatsScope[] = ['mine', 'all'];

/* ---------------- controls ---------------- */

function SearchBox({
  value,
  withOwner,
  onChange,
}: {
  value: string;
  withOwner: boolean;
  onChange(q: string): void;
}) {
  const [draft, setDraft] = useState(value);
  const sent = useRef(value);
  // Back, forward or "clear the filter" changed the address: the field follows it.
  useEffect(() => {
    if (value !== sent.current) {
      sent.current = value;
      setDraft(value);
    }
  }, [value]);
  useEffect(() => {
    if (draft.trim() === sent.current) return;
    const timer = setTimeout(() => {
      sent.current = draft.trim();
      onChange(draft.trim());
    }, CHATS_SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [draft, onChange]);
  return (
    // The field's frame takes its content's width in the wrapping row: the box gives it the
    // whole line below the container's 42rem (the placeholder is read in full).
    <div className="w-full @2xl:w-72" data-testid="chats-search-box">
      <SearchField
        value={draft}
        onValueChange={setDraft}
        onClear={() => {
          sent.current = '';
          setDraft('');
          onChange('');
        }}
        aria-label={t('chats.searchLabel')}
        placeholder={t(withOwner ? 'chats.searchPlaceholderOwner' : 'chats.searchPlaceholder')}
        data-testid="chats-search"
        clearLabel={t('chats.clearSearch')}
        clearTestId="chats-search-clear"
      />
    </div>
  );
}

/** "Benim | Herkes": a radio group (arrow keys move the choice), an administrator's only. */
function ScopeSwitch({
  value,
  onChange,
}: {
  value: ChatsScope;
  onChange(scope: ChatsScope): void;
}) {
  return (
    <Segmented
      value={value}
      onValueChange={onChange}
      label={t('chats.scopeLabel')}
      data-testid="chats-scope"
      options={SCOPES.map((scope) => ({
        value: scope,
        label: t(`chats.scope.${scope}`),
        testId: `chats-scope-${scope}`,
      }))}
    />
  );
}

function ViewChips({
  value,
  counts,
  onChange,
}: {
  value: ChatsView;
  /** The server's numbers; a chip without one shows none. */
  counts: Partial<Record<ChatsView, number>>;
  onChange(view: ChatsView): void;
}) {
  return (
    <ChipGroup label={t('chats.viewLabel')} data-testid="chats-views">
      {CHATS_VIEWS.map((view) => {
        const count = counts[view];
        return (
          <Chip
            key={view}
            pressed={value === view}
            onClick={() => onChange(view)}
            data-testid={`chats-view-${view}`}
            count={count === undefined ? undefined : formatNumber(count)}
            countLabel={
              count === undefined ? undefined : t('chats.count', { count: formatNumber(count) })
            }
            countTestId={`chats-view-count-${view}`}
          >
            {t(`chats.view.${view}`)}
          </Chip>
        );
      })}
    </ChipGroup>
  );
}

/* ---------------- rows ---------------- */

interface RowProps {
  item: ConversationListItem;
  /** The chat store's view of the same conversation, when it holds one: what it is right now. */
  local: Conversation | undefined;
  /** The owner column is shown (an administrator); `me` names their own rows. */
  withOwner: boolean;
  me: string | null;
  onChanged(id: string, deleted: boolean): void;
}

function useRow({ item, local, me, onChanged }: RowProps) {
  const now = local ?? item;
  const target: RowTarget = {
    id: item.id,
    title: now.title,
    archived: now.archivedAt !== null,
  };
  const actions = useRowActions(target, (deleted) => onChanged(item.id, deleted));
  return {
    target,
    actions,
    title: now.title || t('chat.untitled'),
    replying: now.activeMessageId !== null,
    // K-374: only somebody else's conversation carries an owner; it is read-only (no menu).
    own: item.owner === undefined,
    ownerName: item.owner?.name ?? me,
    summary: item.summary,
    updatedAt:
      local !== undefined && Date.parse(local.updatedAt) > Date.parse(item.updatedAt)
        ? local.updatedAt
        : item.updatedAt,
  };
}

const titleLink =
  'min-w-0 truncate rounded-xs font-medium text-fg underline decoration-line-strong underline-offset-3 hover:decoration-fg-secondary';

const hasPlatforms = (summary: ConversationListItem['summary']) =>
  summary !== undefined && summary.platforms.length > 0;
const hasJiraKey = (summary: ConversationListItem['summary']) =>
  summary !== undefined && summary.jiraKey !== null;

function Platforms({ summary }: { summary: ConversationListItem['summary'] }) {
  if (summary === undefined || summary.platforms.length === 0) return <NoValue />;
  const text = summary.platforms.map((platform) => platformLabel(platform)).join(', ');
  return <span title={text}>{text}</span>;
}

function JiraKey({ summary }: { summary: ConversationListItem['summary'] }) {
  if (summary === undefined || summary.jiraKey === null) return <NoValue />;
  return (
    <span className="font-mono text-xs text-fg-secondary" lang="en" title={summary.jiraKey}>
      {summary.jiraKey}
    </span>
  );
}

function Owner({ name }: { name: string | null }) {
  if (name === null) return <NoValue />;
  return <span title={name}>{name}</span>;
}

/** A click anywhere on the row opens the conversation, except on something that acts itself. */
const INTERACTIVE = 'a,button,input,[role="menu"],[role="menuitem"],[role="group"]';

/**
 * One markup for both shapes. The page's content container decides (a CSS container query,
 * 768 px): from there up the rows are a table; below it each row is a card and the header row is
 * only read out. The viewport is not asked: inside a narrow frame of a wide window the rows are
 * cards too. The table roles are written out because a row drawn as a block loses its own.
 *
 * A card is a grid of two columns, and its first two lines are placed by name, not by what
 * happens to be there: line 1 the title (with the menu beside it; across both columns when the
 * row has none, as somebody else's), line 2 the state at the left and the time at the right.
 * The labelled lines follow below, each across both columns.
 */
const cell =
  'block min-w-0 @3xl:table-cell @3xl:h-11 @3xl:border-b @3xl:border-line-subtle @3xl:px-3 @3xl:align-middle @3xl:group-last/row:border-b-0';
/** A cell's column name inside a card; the table has it in its header. */
const cardLabel = 'kicker w-20 shrink-0 @3xl:hidden';
const labelled = 'col-span-2 flex items-center gap-3 @3xl:truncate';

function Row(props: RowProps) {
  const row = useRow(props);
  const { item, withOwner } = props;
  const { mode, setMode, backToView, setArchived, remove, menuButton } = row.actions;
  const navigate = useNavigate();
  const columns = withOwner ? 7 : 6;
  const open = (event: MouseEvent<HTMLTableRowElement>) => {
    if (event.defaultPrevented || (event.target as HTMLElement).closest(INTERACTIVE)) return;
    void navigate({ to: '/c/$conversationId', params: { conversationId: item.id } });
  };

  if (mode === 'confirm-delete')
    return (
      <tr
        role="row"
        className="group/row block @3xl:table-row"
        data-testid="conversation-row"
        data-conversation-id={item.id}
      >
        <td role="cell" colSpan={columns} className={cx(cell, '@3xl:py-1.5')}>
          <DeleteConfirm title={row.title} onCancel={backToView} onConfirm={() => void remove()} />
        </td>
      </tr>
    );

  return (
    <tr
      role="row"
      className={cx(
        'group/row cursor-pointer transition-colors motion-fast',
        'grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-2 rounded-md border border-line bg-panel p-3',
        '@3xl:table-row @3xl:rounded-none @3xl:border-0 @3xl:bg-transparent @3xl:p-0 @3xl:hover:bg-hover',
      )}
      data-testid="conversation-row"
      data-conversation-id={item.id}
      onClick={mode === 'view' ? open : undefined}
    >
      <th
        role="rowheader"
        scope="row"
        className={cx(
          cell,
          'row-start-1 text-left font-normal',
          row.own ? 'col-start-1' : 'col-span-full',
        )}
      >
        {mode === 'rename' ? (
          <RenameField target={row.target} onDone={backToView} />
        ) : (
          <span className="flex min-h-7 min-w-0 items-center gap-2">
            {row.replying ? <ReplyingMark /> : null}
            <Link
              to="/c/$conversationId"
              params={{ conversationId: item.id }}
              data-testid="conversation-link"
              title={row.title}
              className={titleLink}
            >
              {row.title}
            </Link>
          </span>
        )}
      </th>
      {/* K-451: a card has no line for what is not known; the table keeps its dash. */}
      <td
        role="cell"
        className={cx(cell, labelled, 'order-3', !hasJiraKey(row.summary) && '@max-3xl:hidden')}
      >
        {/* The page is Turkish: upper-cased as Turkish, "Jira" would read "JİRA". */}
        <span aria-hidden="true" lang="en" className={cardLabel}>
          {t('chats.column.jira')}
        </span>
        <span className="min-w-0 truncate" data-testid="conversation-jira">
          <JiraKey summary={row.summary} />
        </span>
      </td>
      <td
        role="cell"
        className={cx(cell, labelled, 'order-4', !hasPlatforms(row.summary) && '@max-3xl:hidden')}
      >
        <span aria-hidden="true" className={cardLabel}>
          {t('chats.column.platform')}
        </span>
        <span className="min-w-0 truncate" data-testid="conversation-platforms">
          <Platforms summary={row.summary} />
        </span>
      </td>
      {withOwner ? (
        <td role="cell" className={cx(cell, labelled, 'order-5')}>
          <span aria-hidden="true" className={cardLabel}>
            {t('chats.column.owner')}
          </span>
          <span className="min-w-0 truncate" data-testid="conversation-owner">
            <Owner name={row.ownerName} />
          </span>
        </td>
      ) : null}
      <td role="cell" className={cx(cell, 'col-start-1 row-start-2 @3xl:overflow-hidden')}>
        <ChatStatus summary={row.summary} runCount />
      </td>
      <td
        role="cell"
        className={cx(
          cell,
          'col-start-2 row-start-2 text-right font-mono text-xs whitespace-nowrap text-fg-secondary',
        )}
      >
        <ChatTime value={row.updatedAt} />
      </td>
      <td
        role="cell"
        className={cx(
          cell,
          'col-start-2 row-start-1 text-right @3xl:px-1',
          !row.own && '@max-3xl:hidden',
        )}
      >
        {row.own ? (
          <RowMenu
            target={row.target}
            displayTitle={row.title}
            buttonRef={menuButton}
            onRename={() => setMode('rename')}
            onArchive={(archived) => void setArchived(archived)}
            onDelete={() => setMode('confirm-delete')}
          />
        ) : null}
      </td>
    </tr>
  );
}

const head =
  'kicker h-9 border-b border-line bg-panel px-3 text-left font-normal whitespace-nowrap';

/* ---------------- page ---------------- */

/**
 * `/chats` (K-450, design 9): every conversation the person may see, in a table. The server
 * searches (title, Jira key; the owner's name for an administrator), narrows by status, counts
 * and pages; the filter lives in the address. An administrator also has the owner column and
 * the "Benim | Herkes" switch (default: Benim); a Test mühendisi and a local installation have
 * neither. A row's menu renames, archives and deletes the person's own conversation; somebody
 * else's is read-only. Where the page's container is narrower than 768 px the rows are cards
 * (nothing scrolls sideways).
 */
export default function ChatsPage() {
  const online = useConnection(isOnline);
  const facts = useDeploymentFacts().data;
  const seesOthers = seesOthersConversations(facts);
  const me = facts?.identity.user?.name ?? null;
  const { filter, setFilter } = useChatsFilter();

  const key = chatsFilterKey(filter);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const params = useMemo(() => chatsListParams(filter, seesOthers), [key, seesOthers]);
  const table = useChatsTable(params);
  const { status: _status, ...side } = params;
  const active = useChatsCounts({ ...side, archived: false });
  const archived = useChatsCounts({ ...side, archived: true });

  const counts: Partial<Record<ChatsView, number>> = {};
  if (active.data?.counts !== undefined) {
    counts.all = countOfAll(active.data.counts);
    for (const view of ['waiting', 'running', 'failed', 'passed', 'blocked'] as const)
      counts[view] = active.data.counts[view] ?? 0;
  }
  if (archived.data?.total !== undefined) counts.archived = archived.data.total;
  const total = counts[filter.view];

  // The chat store knows a conversation's title and reply as they are now; a row it deleted is
  // gone at once, one it archived (or brought back) leaves the view at once.
  const conversations = useChat((state) => state.conversations);
  const [gone, setGone] = useState<ReadonlySet<string>>(() => new Set());
  const pages = table.data?.pages;
  const items = useMemo(() => {
    if (pages === undefined) return null;
    const seen = new Set<string>();
    const wantArchived = params.archived;
    return pages
      .flatMap((page) => page.items)
      .filter((item) => {
        if (seen.has(item.id) || gone.has(item.id)) return false;
        seen.add(item.id);
        const local = conversations[item.id];
        return local === undefined || (local.archivedAt !== null) === wantArchived;
      });
  }, [pages, gone, conversations, params.archived]);

  const onChanged = useCallback((id: string, deleted: boolean) => {
    if (deleted) setGone((previous) => new Set(previous).add(id));
    void queryClient.invalidateQueries({ queryKey: chatsKeys.all });
  }, []);

  // K-469: a row that leaves (deleted, archived) takes the keyboard's place with it: the focus
  // would fall to the document and the next Tab would begin at the top of the page. The place
  // goes to the row that was after it, else the one before; with no row left, to the page. Only
  // when the focus was in that row and is nowhere now: a person who has moved on is left alone.
  const page = useRef<HTMLDivElement>(null);
  const focusedRow = useRef<string | null>(null);
  const shown = useRef<readonly string[]>([]);
  const noteFocus = (event: FocusEvent<HTMLDivElement>) => {
    const row = event.target.closest<HTMLElement>('[data-conversation-id]');
    // A row's menu opens outside the page (a portal): the row is still the one being worked on.
    if (row !== null) focusedRow.current = row.dataset.conversationId ?? null;
    else if (event.currentTarget.contains(event.target)) focusedRow.current = null;
  };
  // A press outside the page ends the work on that row, also where nothing takes the focus (empty
  // space, the side bar): a row that leaves later must not pull the keyboard back into the table.
  // The page hears the presses of its own part of the tree first (also those in a row's menu,
  // which is drawn outside the page's element); the document hears them all.
  const pressedHere = useRef(false);
  useEffect(() => {
    const pressed = () => {
      if (!pressedHere.current) focusedRow.current = null;
      pressedHere.current = false;
    };
    document.addEventListener('pointerdown', pressed);
    return () => document.removeEventListener('pointerdown', pressed);
  }, []);
  useEffect(() => {
    const before = shown.current;
    const now = (items ?? []).map((item) => item.id);
    shown.current = now;
    const left = focusedRow.current;
    if (left === null || now.includes(left) || !before.includes(left)) return;
    focusedRow.current = null;
    const active = document.activeElement;
    if (active !== null && active !== document.body) return;
    const at = before.indexOf(left);
    const neighbour = [...before.slice(at + 1), ...before.slice(0, at).reverse()].find((id) =>
      now.includes(id),
    );
    const link =
      neighbour === undefined
        ? null
        : page.current?.querySelector<HTMLElement>(
            `[data-conversation-id="${CSS.escape(neighbour)}"] a[href]`,
          );
    (link ?? page.current)?.focus();
  }, [items]);

  const change = (patch: Partial<ChatsFilter>, options?: { replace?: boolean }) =>
    setFilter({ ...filter, ...patch }, options);
  const onSearch = useCallback(
    (q: string) => setFilter({ ...filter, q }, { replace: true }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [key, setFilter],
  );

  const narrowed = isNarrowed(filter);
  const settling = table.isPlaceholderData;
  const rowProps = { withOwner: seesOthers, me, onChanged };

  return (
    <div
      ref={page}
      // Focusable by script only: where the keyboard goes when the last row has left (K-469).
      tabIndex={-1}
      onFocusCapture={noteFocus}
      onPointerDownCapture={() => {
        pressedHere.current = true;
      }}
      className="flex w-full flex-col gap-4 px-4 py-5 outline-none @2xl:px-6"
      data-testid="chats-page"
      data-view={filter.view}
      data-scope={seesOthers ? filter.scope : 'own'}
    >
      <header className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <h1 className="text-lg font-semibold tracking-tight text-fg">{t('chats.title')}</h1>
        {total !== undefined ? (
          <p className="text-sm text-fg-secondary" data-testid="chats-count" aria-live="polite">
            {t('chats.count', { count: formatNumber(total) })}
          </p>
        ) : null}
      </header>

      <div className="flex flex-wrap items-center gap-3">
        <SearchBox value={filter.q} withOwner={seesOthers} onChange={onSearch} />
        {seesOthers ? (
          <ScopeSwitch value={filter.scope} onChange={(scope) => change({ scope })} />
        ) : null}
        <ViewChips value={filter.view} counts={counts} onChange={(view) => change({ view })} />
      </div>

      {!online && items === null ? (
        <p
          className="rounded-md border border-line bg-panel px-4 py-3 text-sm text-fg-secondary"
          role="status"
          data-testid="chats-offline"
        >
          {t('chats.offline')}
        </p>
      ) : table.isPending ? (
        <div
          className="flex flex-col gap-3 rounded-md border border-line bg-panel p-4"
          role="status"
          aria-label={t('chats.loading')}
          data-testid="chats-loading"
        >
          <Skeleton className="h-4 w-48" />
          <Skeleton className="h-3 w-80 max-w-full" />
          <Skeleton className="h-3 w-64 max-w-full" />
        </div>
      ) : table.isError && items === null ? (
        <div className="rounded-md border border-line bg-panel p-4" data-testid="chats-error">
          <ErrorState
            compact
            title={t('chats.loadErrorTitle')}
            description={readFailureText(table.error).summary}
            detail={readFailureText(table.error).detail ?? undefined}
            actions={
              <Button size="sm" onClick={() => void table.refetch()}>
                {t('common.retry')}
              </Button>
            }
          />
        </div>
      ) : items !== null && items.length === 0 && !settling ? (
        <div
          className="flex justify-center rounded-md border border-line bg-panel px-4 py-10"
          data-testid={narrowed ? 'chats-no-match' : 'conversation-list-empty'}
        >
          {filter.view === 'archived' && filter.q === '' ? (
            <EmptyState
              icon={<MessagesSquare aria-hidden="true" />}
              title={t('chats.emptyArchivedTitle')}
              description={t('chats.emptyArchivedBody')}
            />
          ) : narrowed ? (
            <EmptyState
              icon={<SearchX aria-hidden="true" />}
              title={t('chats.noMatchTitle')}
              description={t('chats.noMatchBody')}
              actions={
                <Button
                  size="sm"
                  onClick={() => setFilter({ ...DEFAULT_CHATS_FILTER, scope: filter.scope })}
                  data-testid="chats-clear-filter"
                >
                  {t('chats.clearFilter')}
                </Button>
              }
            />
          ) : (
            <EmptyState
              icon={<MessagesSquare aria-hidden="true" />}
              title={t('chats.emptyTitle')}
              description={t(
                seesOthers && filter.scope === 'mine' ? 'chats.emptyMineBody' : 'chats.emptyBody',
              )}
              actions={
                <Link to="/" className={buttonClass('secondary', 'sm')}>
                  {t('chat.newChat')}
                </Link>
              }
            />
          )}
        </div>
      ) : (
        <div className="@3xl:overflow-hidden @3xl:rounded-md @3xl:border @3xl:border-line">
          <table
            role="table"
            className="block w-full table-fixed border-separate border-spacing-0 text-sm text-fg-body @3xl:table"
            aria-label={t('chats.tableLabel')}
            aria-busy={settling || undefined}
            data-testid="conversation-list"
          >
            <thead role="rowgroup" className="sr-only @3xl:not-sr-only @3xl:table-header-group">
              <tr role="row">
                <th role="columnheader" scope="col" className={head}>
                  {t('chats.column.chat')}
                </th>
                <th
                  role="columnheader"
                  scope="col"
                  lang="en"
                  className={cx(head, 'w-28')}
                  data-testid="chats-column-jira"
                >
                  {t('chats.column.jira')}
                </th>
                {/*
                  K-463: two platforms are read whole where the page has the room (10 rem from a
                  56 rem page on: "Mobil web, Android" is about 8 rem of text); the narrowest
                  table keeps 7 rem, the "Sohbet" column needs the rest there.
                */}
                <th role="columnheader" scope="col" className={cx(head, 'w-28 @4xl:w-40')}>
                  {t('chats.column.platform')}
                </th>
                {seesOthers ? (
                  <th role="columnheader" scope="col" className={cx(head, 'w-32')}>
                    {t('chats.column.owner')}
                  </th>
                ) : null}
                <th role="columnheader" scope="col" className={cx(head, 'w-44')}>
                  {t('chats.column.result')}
                </th>
                <th role="columnheader" scope="col" className={cx(head, 'w-24 text-right')}>
                  {t('chats.column.updated')}
                </th>
                <th role="columnheader" scope="col" className={cx(head, 'w-10 px-1')}>
                  <span className="sr-only">{t('chats.column.actions')}</span>
                </th>
              </tr>
            </thead>
            <tbody
              role="rowgroup"
              className={cx('flex flex-col gap-2 @3xl:table-row-group', settling && 'opacity-60')}
            >
              {(items ?? []).map((item) => (
                <Row key={item.id} item={item} local={conversations[item.id]} {...rowProps} />
              ))}
            </tbody>
          </table>
        </div>
      )}

      {table.hasNextPage && items !== null && items.length > 0 ? (
        <div className="flex flex-wrap items-center gap-3">
          <Button
            size="sm"
            variant="ghost"
            loading={table.isFetchingNextPage}
            onClick={() => void table.fetchNextPage()}
            data-testid="conversation-load-more"
          >
            {t('chat.list.loadMore')}
          </Button>
          {table.isFetchNextPageError ? (
            <p className="text-xs text-failure" role="alert">
              {t('chats.moreFailed')}
            </p>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
