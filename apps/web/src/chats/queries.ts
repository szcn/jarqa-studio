import type { ConversationListResponse, ExecutionEvent } from '@studio/contracts';
import {
  keepPreviousData,
  useInfiniteQuery,
  useQuery,
  type QueryClient,
} from '@tanstack/react-query';
import { api } from '../api/client';
import { queryClient } from '../api/queries';
import { useChat, type ChatStoreApi } from '../chat/store';
import { isOnline } from '../connection/machine';
import { useConnection, type ConnectionMonitor } from '../connection/monitor';
import { isLiveRow, type ChatsListParams } from './model';

/**
 * K-450: the conversation lists the server narrows and summarises (`GET /api/conversations`
 * with `q`, `scope`, `status`, `includeTotal`, `includeCounts`, `include=summary`): the sidebar's
 * last three and the full-page table. The chat store stays the source of what a conversation IS
 * right now (title, reply in progress); these reads add what only the server can say (which rows
 * match, what the last request came to, Jira key, platforms, open question, the counts).
 */

/** The sidebar shows the person's own last conversations: this many. */
export const RECENT_CHATS = 3;
export const CHATS_PAGE_SIZE = 50;
/** While a shown row works or waits, the list is read again this often (events come first). */
export const CHATS_POLL_MS = 8000;
/** Changes that arrive together become one read; one more at the end of the window. */
export const CHATS_SYNC_WINDOW_MS = 400;

/** One seam for the reads, so a test answers them without a server. */
export const chatsApi = {
  list: async (
    params: Parameters<typeof api.listConversations>[0],
  ): Promise<ConversationListResponse> => (await api.listConversations(params)).data,
};

export const chatsKeys = {
  all: ['chats'] as const,
  recent: ['chats', 'recent'] as const,
  table: (params: ChatsListParams) => ['chats', 'table', params] as const,
  /** The counts of one side (active or archive) under a scope and a search. */
  counts: (params: Omit<ChatsListParams, 'status'>) => ['chats', 'counts', params] as const,
};

const poll = (items: ConversationListResponse['items'] | undefined) =>
  items?.some(isLiveRow) === true ? CHATS_POLL_MS : false;

/**
 * The person's OWN last conversations (`scope=mine`, also for an administrator) with their
 * summaries, and how many own conversations there are (`total`).
 */
export function useRecentChats() {
  const online = useConnection(isOnline);
  return useQuery(
    {
      queryKey: chatsKeys.recent,
      queryFn: () =>
        chatsApi.list({
          scope: 'mine',
          limit: RECENT_CHATS,
          include: 'summary',
          includeTotal: true,
        }),
      enabled: online,
      staleTime: 0,
      placeholderData: keepPreviousData,
      refetchInterval: (query) => poll(query.state.data?.items),
    },
    queryClient,
  );
}

/** The table's rows, page by page (the server's cursor; every page carries the same filters). */
export function useChatsTable(params: ChatsListParams) {
  const online = useConnection(isOnline);
  return useInfiniteQuery(
    {
      queryKey: chatsKeys.table(params),
      queryFn: ({ pageParam }) =>
        chatsApi.list({
          ...params,
          limit: CHATS_PAGE_SIZE,
          cursor: pageParam,
          include: 'summary',
        }),
      initialPageParam: null as string | null,
      getNextPageParam: (last) => last.nextCursor ?? undefined,
      enabled: online,
      staleTime: 0,
      // While another filter is being read the rows of the last one stay (marked as such).
      placeholderData: keepPreviousData,
      refetchInterval: (query) => poll(query.state.data?.pages.flatMap((page) => page.items)),
    },
    queryClient,
  );
}

/**
 * The numbers on the chips, under a scope and a search, whatever status is chosen: how many of the
 * active rows are in each status, and how many rows the archive has (only that is shown, and it
 * costs the server next to nothing). One row is asked for; only the numbers are used.
 */
export function useChatsCounts(params: Omit<ChatsListParams, 'status'>) {
  const online = useConnection(isOnline);
  return useQuery(
    {
      queryKey: chatsKeys.counts(params),
      queryFn: () =>
        chatsApi.list({
          ...params,
          limit: 1,
          ...(params.archived ? { includeTotal: true } : { includeCounts: true }),
        }),
      enabled: online,
      staleTime: 0,
      placeholderData: keepPreviousData,
    },
    queryClient,
  );
}

/**
 * Events after which a list row may read differently on the server. A conversation the chat
 * store already holds also announces itself through the store (see `startChatsSync`); the
 * events cover the rows it does not hold (beyond its first page, or somebody else's).
 */
const LIST_EVENTS: ReadonlySet<ExecutionEvent['type']> = new Set<ExecutionEvent['type']>([
  'conversation.created',
  'conversation.updated',
  'conversation.deleted',
  'message.started',
  'message.completed',
  'message.failed',
  'message.cancelled',
  'question.asked',
  'question.answered',
  'run.created',
  'run.state',
  'jira.context.changed',
]);

type ChatsMonitor = Pick<ConnectionMonitor, 'onEvent' | 'onSyncNeeded' | 'onBootChanged'>;

/**
 * Keeps the sidebar's last three and the table current without a reload. The lists are read
 * again when
 *  - the chat store's conversations change (a title, a reply that starts or ends, a new,
 *    archived or deleted conversation: the store hears `conversation.*` and `message.*`, and
 *    the person's own rename / archive / delete lands there first),
 *  - one of `LIST_EVENTS` arrives (a run opens or changes state, a question is asked or
 *    answered, the Jira focus changes),
 *  - events may have been missed (reconnect) or another server process answers.
 * Reads are coalesced: at once, then at most one more per `CHATS_SYNC_WINDOW_MS`. Only mounted
 * queries are fetched. No event of its own is needed from the server.
 */
export function startChatsSync(
  monitor: ChatsMonitor,
  client: QueryClient = queryClient,
  store: ChatStoreApi = useChat,
): () => void {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let again = false;
  const invalidate = () => {
    if (timer !== null) {
      again = true;
      return;
    }
    void client.invalidateQueries({ queryKey: chatsKeys.all });
    timer = setTimeout(() => {
      timer = null;
      if (again) {
        again = false;
        invalidate();
      }
    }, CHATS_SYNC_WINDOW_MS);
  };
  const stops = [
    monitor.onEvent((event) => {
      if (LIST_EVENTS.has(event.type)) invalidate();
    }),
    monitor.onSyncNeeded(invalidate),
    monitor.onBootChanged(invalidate),
    store.subscribe((state, previous) => {
      if (state.conversations !== previous.conversations) invalidate();
    }),
  ];
  return () => {
    for (const stop of stops) stop();
    if (timer !== null) clearTimeout(timer);
    timer = null;
    again = false;
  };
}
