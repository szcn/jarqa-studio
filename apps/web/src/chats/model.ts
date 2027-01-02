import {
  CONVERSATION_SEARCH_MAX,
  type ConversationListItem,
  type ConversationListStatus,
  type DeploymentFacts,
} from '@studio/contracts';

/**
 * K-450: the filter of `/chats` (the full-page conversation table) and what the address says
 * about it. The server searches, filters, counts and pages; nothing here narrows rows.
 */

/** One chip is on at a time: everything, one status, or the archive. */
export const CHATS_VIEWS = [
  'all',
  'waiting',
  'running',
  'failed',
  'passed',
  'blocked',
  'archived',
] as const;
export type ChatsView = (typeof CHATS_VIEWS)[number];

export type ChatsScope = 'mine' | 'all';

export interface ChatsFilter {
  q: string;
  /** Only an administrator has the choice; for everybody else the server's own rule holds. */
  scope: ChatsScope;
  view: ChatsView;
}

/** The address without parameters: my conversations, every status, not the archive. */
export const DEFAULT_CHATS_FILTER: ChatsFilter = { q: '', scope: 'mine', view: 'all' };

const STATUS_VIEWS: readonly string[] = ['waiting', 'running', 'failed', 'passed', 'blocked'];

/** The router reads `?q=123` as a number and `?archived=true` as a boolean. */
const text = (value: unknown): string =>
  typeof value === 'string'
    ? value
    : typeof value === 'number' || typeof value === 'boolean'
      ? String(value)
      : '';

/** Address → filter. Anything the page does not know is left out, never an error. */
export function parseChatsSearch(search: Record<string, unknown>): ChatsFilter {
  const status = text(search.status);
  const archived = text(search.archived);
  return {
    q: text(search.q).trim().slice(0, CONVERSATION_SEARCH_MAX),
    scope: text(search.scope) === 'all' ? 'all' : 'mine',
    view:
      archived === '1' || archived === 'true'
        ? 'archived'
        : STATUS_VIEWS.includes(status)
          ? (status as ChatsView)
          : 'all',
  };
}

/** Filter → address, in one fixed order and without the defaults. */
export function toChatsSearch(filter: ChatsFilter): Record<string, string | number> {
  // `archived` is the number: the router writes a string "1" in quotes (`archived=%221%22`).
  const search: Record<string, string | number> = {};
  if (filter.q.trim() !== '') search.q = filter.q.trim();
  if (filter.scope === 'all') search.scope = 'all';
  if (filter.view === 'archived') search.archived = 1;
  else if (filter.view !== 'all') search.status = filter.view;
  return search;
}

export const chatsFilterKey = (filter: ChatsFilter) => JSON.stringify(toChatsSearch(filter));

/** Does the filter narrow anything (search or a chip)? The scope is a view, not a narrowing. */
export const isNarrowed = (filter: ChatsFilter) => filter.q.trim() !== '' || filter.view !== 'all';

/** What the list request carries for a filter. `scope` is sent only for an administrator. */
export interface ChatsListParams {
  archived: boolean;
  q?: string;
  scope?: ChatsScope;
  status?: ConversationListStatus;
}

export function chatsListParams(filter: ChatsFilter, seesOthers: boolean): ChatsListParams {
  const q = filter.q.trim();
  return {
    archived: filter.view === 'archived',
    ...(q !== '' ? { q } : {}),
    ...(seesOthers ? { scope: filter.scope } : {}),
    ...(filter.view !== 'all' && filter.view !== 'archived' ? { status: filter.view } : {}),
  };
}

/**
 * Does this person receive other people's conversations (K-373)? An administrator of a shared
 * installation, with roles (`role: 'admin'`) or without (`admin: true`). A Test mühendisi and
 * a local installation (no identity) never do: no owner column, no "Benim | Herkes" switch.
 */
export const seesOthersConversations = (facts: DeploymentFacts | undefined): boolean => {
  const user = facts?.identity.user;
  return user !== undefined && user !== null && (user.admin === true || user.role === 'admin');
};

/** The total without a status filter: `waiting` overlaps the other nine, which add up to it. */
export function countOfAll(counts: Partial<Record<ConversationListStatus, number>>): number {
  let sum = 0;
  for (const [status, count] of Object.entries(counts)) {
    if (status !== 'waiting') sum += count ?? 0;
  }
  return sum;
}

/** A row needs watching: a reply streams, a run works or a question waits for the person. */
export const isLiveRow = (item: ConversationListItem): boolean =>
  item.activeMessageId !== null ||
  item.summary?.openQuestion === true ||
  item.summary?.result?.verdict === 'in_progress';
