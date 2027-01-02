import type { ExecutionEvent, JiraIssueRead, Message } from '@studio/contracts';
import type { QueryClient } from '@tanstack/react-query';
import { create } from 'zustand';
import { describeJiraFailure, jiraApi, type JiraApi, type JiraFailure } from '../../api/jira';
import { jiraKeys } from '../../api/jiraQueries';
import { queryClient } from '../../api/queries';
import type { ConnectionMonitor } from '../../connection/monitor';

/*
 * What the conversation shows about Jira beyond what the server keeps for it: the reads the
 * user asked for from the composer (in flight, failed, cancelled, done), the reads an agent made
 * while this page was open (`jira.issue.read`), and the moments the focus issue changed. Memory
 * only, per conversation: after a reload the conversation's focus issue and its read come from
 * `GET /api/conversations/:id/jira`, which is the durable part.
 *
 * Jira text is never kept here. A finished read is put into the query cache (`jiraKeys.read`)
 * and named by its id; a failure keeps the server's code and reason, not Jira's answer.
 */

export type JiraAttemptStatus = 'reading' | 'failed' | 'cancelled' | 'done';

export interface JiraAttempt {
  id: string;
  conversationId: string;
  /** What is sent as `ref`: the key (never the pasted address; the connection names the site). */
  issueKey: string;
  /** The chosen connection; null lets the server pick the only one. */
  connectionId: string | null;
  status: JiraAttemptStatus;
  failure: JiraFailure | null;
  /** When the failure was shown (the rate-limit countdown counts from here). */
  failedAt: number | null;
  readId: string | null;
  at: number;
}

/** A read somebody else made in this conversation (an agent's `jira.issue.get`). */
export interface JiraSeenRead {
  readId: string;
  issueKey: string;
  connectionId: string;
  at: number;
}

export interface JiraFocusNotice {
  id: string;
  from: string;
  to: string;
  at: number;
}

interface ConversationJiraState {
  attempts: JiraAttempt[];
  seen: JiraSeenRead[];
  notices: JiraFocusNotice[];
}

export const EMPTY_CONVERSATION: ConversationJiraState = {
  attempts: [],
  seen: [],
  notices: [],
};

export interface JiraChatStore {
  conversations: Record<string, ConversationJiraState>;
  /** Reads `issueKey` into the conversation (it becomes the focus issue). Returns the attempt id. */
  read(input: { conversationId: string; issueKey: string; connectionId: string | null }): string;
  retry(attemptId: string): void;
  /** Stops a read in flight: the request is aborted and the server stops asking Jira. */
  cancel(attemptId: string): void;
  /** Removes a failed or cancelled attempt (a read in flight is stopped first). */
  dismiss(attemptId: string): void;
  /**
   * Keeps the card of a read that is only on screen because it is the stored focus (after a
   * reload): once the focus is removed nothing else would show it, or what was just done to it.
   */
  keepRead(read: {
    id: string;
    conversationId: string | null;
    issueKey: string;
    connectionId: string;
    /** Where the card stood in the conversation (it does not move); now when not known. */
    at?: number;
  }): void;
  /** `jira.issue.read` / `jira.context.changed` of any conversation. */
  noteEvent(event: ExecutionEvent): void;
}

export interface JiraChatDeps {
  api?: Pick<JiraApi, 'issues'>;
  client?: QueryClient;
  now?: () => number;
  newId?: () => string;
}

export function createJiraChatStore(deps: JiraChatDeps = {}) {
  const api = deps.api ?? jiraApi;
  const client = deps.client ?? queryClient;
  const now = deps.now ?? Date.now;
  const newId = deps.newId ?? (() => crypto.randomUUID());
  /** Abort handles of reads in flight. Not state: nothing renders from them. */
  const running = new Map<string, AbortController>();

  return create<JiraChatStore>()((set, get) => {
    const update = (
      conversationId: string,
      change: (state: ConversationJiraState) => ConversationJiraState,
    ) =>
      set((state) => ({
        conversations: {
          ...state.conversations,
          [conversationId]: change(state.conversations[conversationId] ?? EMPTY_CONVERSATION),
        },
      }));

    const find = (attemptId: string): JiraAttempt | undefined => {
      for (const conversation of Object.values(get().conversations)) {
        const attempt = conversation.attempts.find((entry) => entry.id === attemptId);
        if (attempt) return attempt;
      }
      return undefined;
    };

    const patch = (attempt: JiraAttempt, next: Partial<JiraAttempt>) =>
      update(attempt.conversationId, (state) => ({
        ...state,
        attempts: state.attempts.map((entry) =>
          entry.id === attempt.id ? { ...entry, ...next } : entry,
        ),
      }));

    const addNotice = (conversationId: string, from: string, to: string) =>
      update(conversationId, (state) => {
        // The read's own answer and the event say the same thing; it is told once.
        const last = state.notices.at(-1);
        if (last && last.from === from && last.to === to) return state;
        return { ...state, notices: [...state.notices, { id: newId(), from, to, at: now() }] };
      });

    async function run(attempt: JiraAttempt): Promise<void> {
      const controller = new AbortController();
      running.set(attempt.id, controller);
      let read: JiraIssueRead;
      try {
        read = await api.issues.read(
          {
            ref: attempt.issueKey,
            conversationId: attempt.conversationId,
            ...(attempt.connectionId === null ? {} : { connectionId: attempt.connectionId }),
          },
          { signal: controller.signal },
        );
      } catch (error) {
        // Cancelled by the user: `cancel` already said so.
        if (controller.signal.aborted) return;
        if (find(attempt.id) === undefined) return;
        patch(attempt, {
          status: 'failed',
          failure: describeJiraFailure(error),
          failedAt: now(),
        });
        return;
      } finally {
        if (running.get(attempt.id) === controller) running.delete(attempt.id);
      }
      if (controller.signal.aborted || find(attempt.id) === undefined) return;
      client.setQueryData(jiraKeys.read(read.id), read);
      void client.invalidateQueries({ queryKey: jiraKeys.conversation(attempt.conversationId) });
      patch(attempt, { status: 'done', readId: read.id, failure: null, failedAt: null });
      if (read.focusChangedFrom !== null)
        addNotice(attempt.conversationId, read.focusChangedFrom, read.issueKey);
    }

    return {
      conversations: {},

      read({ conversationId, issueKey, connectionId }) {
        const attempt: JiraAttempt = {
          id: newId(),
          conversationId,
          issueKey,
          connectionId,
          status: 'reading',
          failure: null,
          failedAt: null,
          readId: null,
          at: now(),
        };
        update(conversationId, (state) => ({ ...state, attempts: [...state.attempts, attempt] }));
        void run(attempt);
        return attempt.id;
      },

      retry(attemptId) {
        const attempt = find(attemptId);
        if (!attempt || attempt.status === 'reading' || attempt.status === 'done') return;
        patch(attempt, { status: 'reading', failure: null, failedAt: null });
        void run(attempt);
      },

      cancel(attemptId) {
        const attempt = find(attemptId);
        if (!attempt || attempt.status !== 'reading') return;
        running.get(attemptId)?.abort();
        running.delete(attemptId);
        patch(attempt, { status: 'cancelled' });
      },

      dismiss(attemptId) {
        const attempt = find(attemptId);
        if (!attempt || attempt.status === 'done') return;
        running.get(attemptId)?.abort();
        running.delete(attemptId);
        update(attempt.conversationId, (state) => ({
          ...state,
          attempts: state.attempts.filter((entry) => entry.id !== attemptId),
        }));
      },

      keepRead(read) {
        if (read.conversationId === null) return;
        update(read.conversationId, (state) =>
          state.seen.some((entry) => entry.readId === read.id) ||
          state.attempts.some((entry) => entry.readId === read.id)
            ? state
            : {
                ...state,
                seen: [
                  ...state.seen,
                  {
                    readId: read.id,
                    issueKey: read.issueKey,
                    connectionId: read.connectionId,
                    at: read.at ?? now(),
                  },
                ],
              },
        );
      },

      noteEvent(event) {
        if (event.type === 'jira.issue.read') {
          const { conversationId, readId, issueKey, connectionId } = event.payload;
          if (conversationId === null) return;
          update(conversationId, (state) =>
            state.seen.some((entry) => entry.readId === readId)
              ? state
              : { ...state, seen: [...state.seen, { readId, issueKey, connectionId, at: now() }] },
          );
        } else if (event.type === 'jira.context.changed') {
          const change = event.payload.focusChange;
          if (change) addNotice(event.payload.conversationId, change.from, change.to);
        }
      },
    };
  });
}

export type JiraChatStoreApi = ReturnType<typeof createJiraChatStore>;

export const useJiraChat = createJiraChatStore();

let stopSync: (() => void) | null = null;

/**
 * One subscription for the page, opened by the first conversation that shows Jira: reads and
 * focus changes of every conversation are noted, so a card is there when its conversation is
 * opened again. Idempotent.
 */
export function ensureJiraChatSync(
  monitor: Pick<ConnectionMonitor, 'onEvent'>,
  store: JiraChatStoreApi = useJiraChat,
): void {
  stopSync ??= monitor.onEvent((event) => {
    if (event.type === 'jira.issue.read' || event.type === 'jira.context.changed')
      store.getState().noteEvent(event);
  });
}

/** Tests only. */
export function stopJiraChatSync(): void {
  stopSync?.();
  stopSync = null;
}

/* ------------------------------------------------------------------ view */

export type JiraThreadEntry =
  | { type: 'attempt'; key: string; at: number; attempt: JiraAttempt }
  | { type: 'read'; key: string; at: number; readId: string; attemptId: string | null }
  | { type: 'notice'; key: string; at: number; notice: JiraFocusNotice }
  /** E-02 (K-150): the open questions the agent stored for the focus issue, answerable here. */
  | { type: 'questions'; key: string; at: number; conversationId: string };

/** What the server keeps for the conversation that the thread is built from. */
export interface JiraThreadServerState {
  /** Every read made in the conversation (`ConversationJiraContext.reads`, #147). */
  reads?: readonly { readId: string; readAt: string }[];
  /** When the agent last stored open questions for the focus issue (`agentQuestionsAt`). */
  questions?: { conversationId: string; at: string } | null;
}

const timeOf = (iso: string): number => {
  const at = Date.parse(iso);
  return Number.isNaN(at) ? 0 : at;
};

/**
 * What the conversation shows, oldest first. A read is one card whoever made it: the user's own
 * attempt, an agent's read heard as an event, and the conversation's stored focus read are the
 * same card when they name the same read. `focus` is the durable part (`ConversationJiraContext`).
 */
export function jiraThread(
  state: ConversationJiraState,
  focus: {
    readId: string;
    setAt: string;
    focusChangedFrom: string | null;
    issueKey: string;
  } | null,
  server: JiraThreadServerState = {},
): JiraThreadEntry[] {
  const entries: JiraThreadEntry[] = [];
  const shown = new Set<string>();
  for (const attempt of state.attempts) {
    if (attempt.status === 'done' && attempt.readId !== null) {
      if (shown.has(attempt.readId)) continue;
      shown.add(attempt.readId);
      entries.push({
        type: 'read',
        key: `read:${attempt.readId}`,
        at: attempt.at,
        readId: attempt.readId,
        attemptId: attempt.id,
      });
    } else if (attempt.status !== 'done') {
      entries.push({ type: 'attempt', key: `attempt:${attempt.id}`, at: attempt.at, attempt });
    }
  }
  for (const seen of state.seen) {
    if (shown.has(seen.readId)) continue;
    shown.add(seen.readId);
    entries.push({
      type: 'read',
      key: `read:${seen.readId}`,
      at: seen.at,
      readId: seen.readId,
      attemptId: null,
    });
  }
  // After a reload the reads made before it come from the server (#147): the card stays where
  // the read was made.
  for (const read of server.reads ?? []) {
    if (shown.has(read.readId)) continue;
    shown.add(read.readId);
    entries.push({
      type: 'read',
      key: `read:${read.readId}`,
      at: timeOf(read.readAt),
      readId: read.readId,
      attemptId: null,
    });
  }
  if (focus !== null && !shown.has(focus.readId)) {
    const at = Date.parse(focus.setAt);
    entries.push({
      type: 'read',
      key: `read:${focus.readId}`,
      at: Number.isNaN(at) ? 0 : at,
      readId: focus.readId,
      attemptId: null,
    });
  }
  const notices = [...state.notices];
  // After a reload the change is still told: the focus read itself says what it replaced.
  if (
    focus !== null &&
    focus.focusChangedFrom !== null &&
    !notices.some(
      (notice) => notice.to === focus.issueKey && notice.from === focus.focusChangedFrom,
    )
  ) {
    const at = Date.parse(focus.setAt);
    notices.push({
      id: `focus:${focus.readId}`,
      from: focus.focusChangedFrom,
      to: focus.issueKey,
      at: Number.isNaN(at) ? 0 : at,
    });
  }
  for (const notice of notices)
    entries.push({ type: 'notice', key: `notice:${notice.id}`, at: notice.at, notice });
  if (server.questions)
    entries.push({
      type: 'questions',
      key: `questions:${server.questions.conversationId}`,
      at: timeOf(server.questions.at),
      conversationId: server.questions.conversationId,
    });
  // Stable: entries of one moment keep the order above (a read before the notice it caused).
  return entries
    .map((entry, index) => ({ entry, index }))
    .sort((a, b) => a.entry.at - b.entry.at || a.index - b.index)
    .map(({ entry }) => entry);
}

/**
 * Where each entry stands among the loaded messages (oldest first): after the last message that
 * existed at its time, like a draft card (`''`: before every loaded message). A card read while
 * the conversation went on stays where it was read; newer messages and replies come after it.
 *
 * What an agent read while it wrote its answer stands before that answer: a finished conversation
 * ends with what came of it, not with the issue it was about. What the person read themselves
 * comes last, where they are looking.
 */
export function jiraAnchors(
  entries: readonly JiraThreadEntry[],
  ids: readonly string[],
  messageOf: (id: string) => Pick<Message, 'role' | 'createdAt' | 'completedAt'> | undefined,
): Map<string, JiraThreadEntry[]> {
  const messages = ids.map(messageOf);
  const anchors = new Map<string, JiraThreadEntry[]>();
  for (const entry of entries) {
    const next = messages.findIndex(
      (message) => message === undefined || !(Date.parse(message.createdAt) <= entry.at),
    );
    let index = (next === -1 ? messages.length : next) - 1;
    const answer = messages[index];
    if (
      (entry.type === 'notice' || (entry.type === 'read' && entry.attemptId === null)) &&
      answer?.role === 'assistant' &&
      (answer.completedAt === null || Date.parse(answer.completedAt) >= entry.at)
    )
      index -= 1;
    const anchor = ids[index] ?? '';
    anchors.set(anchor, [...(anchors.get(anchor) ?? []), entry]);
  }
  return anchors;
}

/* ----------------------------------------------------------------- focus */

/**
 * The read the user just asked for from the mention bar. Its button is gone once it is pressed,
 * so the focus goes to the card of that read instead of to nowhere: first the card that says it
 * is being read, then the card of the read (or of its failure) that replaces it.
 */
let focusWanted: string | null = null;

export function wantJiraFocus(attemptId: string): void {
  focusWanted = attemptId;
}

/**
 * Asked by a card of `attemptId` once it is on screen: should it take the focus now? Only while
 * the focus is nowhere (on the page body): a user who moved on is never pulled back. `final`:
 * this card stays (a read, a failure, a cancellation), so nothing waits any longer.
 */
export function claimJiraFocus(attemptId: string, final: boolean): boolean {
  if (focusWanted !== attemptId) return false;
  const active = document.activeElement;
  const free = active === null || active === document.body;
  if (final || !free) focusWanted = null;
  return free;
}
