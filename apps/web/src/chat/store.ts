import {
  CONVERSATION_TITLE_MAX,
  DeviceBridgeViewQuery,
  MESSAGE_TEXT_MAX,
  messageText,
  type Conversation,
  type ConversationDetail,
  type ConversationDeviceChoice,
  type ExecutionEvent,
  type Message,
  type ProviderKind,
  type SendAccepted,
  type UpdateConversationRequest,
} from '@studio/contracts';
import { create } from 'zustand';
import { api as defaultApi, ApiClientError, type ApiClient } from '../api/client';
import { isConflict } from '../api/conflict';
import { orchestrationApi, type OrchestrationApi } from '../api/orchestration';
import type { ConnectionMonitor, DeltaFrame } from '../connection/monitor';
import type { MessageKey } from '../i18n';

/**
 * Conversation state: the conversation list, the open conversation with its messages, and the
 * actions that change them. Everything here is server truth or a pending local send; nothing is
 * made up. Three inputs keep it current:
 *
 *   REST      snapshots (list page, conversation detail, one message)
 *   events    `conversation.*` and `message.*` from the event stream (durable, replayed)
 *   deltas    pieces of a streaming reply, placed by offset (not replayed)
 *
 * FAZ 3 adds parts that are not text (`tool_activity`, `draft_ref`, `question`, `agent_run`).
 * No delta carries them: the event that announces one (`tool.*`, `question.asked`,
 * `agent.run.started`, `workspace.draft.updated`) makes the store read the reply again. What a
 * part refers to (the draft, the question, the run) is read by the part's own component.
 *
 * Messages are merged by id, so a snapshot and the events around it can arrive in any order
 * without producing a duplicate.
 */

export type ChatApi = Pick<
  ApiClient,
  | 'listConversations'
  | 'createConversation'
  | 'sendMessage'
  | 'getConversation'
  | 'listMessages'
  | 'getMessage'
  | 'updateConversation'
  | 'deleteConversation'
  | 'cancelConversation'
  | 'editMessage'
  | 'retryMessage'
>;

/** The two orchestration calls a conversation makes: who answers it, and task selection. */
export type ChatOrchestrationApi = Pick<OrchestrationApi, 'setConversationAgent' | 'select'>;

/* ---- Errors ---- */

export type ChatFailure =
  /** Nothing to send. */
  | 'empty'
  | 'too_long'
  /** The conversation has a reply in progress (locally known, or 409 `conversation_busy`). */
  | 'busy'
  /** An earlier send, retry or edit of this conversation has not been answered yet. */
  | 'sending'
  /** 503 `provider_unavailable`; `detail` carries the server's reason. */
  | 'provider_unavailable'
  /** No answer from the server. A send can be repeated safely: it keeps its `clientRequestId`. */
  | 'unreachable'
  | 'not_found'
  /** The server refused the request itself (validation). */
  | 'rejected'
  /** Task selection only: 409 `conflict`, every run slot of the server is taken. */
  | 'select_capacity'
  | 'failed';

export type ChatErrorKey = Extract<MessageKey, `chat.errors.${string}`>;

export interface ChatError {
  reason: ChatFailure;
  /** Message to show: `t(error.key, error.params)`. */
  key: ChatErrorKey;
  params?: Record<string, number>;
  /** The server's own explanation, when it sent one. */
  detail: string | null;
  /**
   * K-379: the device bridge's notice code, when a mobile test could not start (409 with
   * `details: [{ path: 'deviceBridge', message: <code> }]`). `detail` is then the sentence the
   * person is shown as it is (`chatErrorText`).
   */
  deviceBridge?: string;
  /**
   * K-391: what the refused mobile test asked for (`deviceBridge.platform` and
   * `deviceBridge.kind` of the same 409), as `GET /api/device-bridge` takes it. A detail the
   * server did not send, or a value the contract does not know, is left out.
   */
  deviceBridgeAsk?: DeviceBridgeViewQuery;
}

const ERROR_KEYS = {
  empty: 'chat.errors.empty',
  too_long: 'chat.errors.tooLong',
  busy: 'chat.errors.busy',
  sending: 'chat.errors.sending',
  provider_unavailable: 'chat.errors.providerUnavailable',
  unreachable: 'chat.errors.unreachable',
  not_found: 'chat.errors.notFound',
  rejected: 'chat.errors.rejected',
  select_capacity: 'chat.errors.selectCapacity',
  failed: 'chat.errors.failed',
} as const satisfies Record<ChatFailure, ChatErrorKey>;

export function chatError(reason: ChatFailure, detail: string | null = null): ChatError {
  const error: ChatError = { reason, key: ERROR_KEYS[reason], detail };
  if (reason === 'too_long') error.params = { max: MESSAGE_TEXT_MAX };
  return error;
}

export function toChatError(error: unknown): ChatError {
  if (!(error instanceof ApiClientError)) return chatError('failed');
  const detail = error.kind === 'api' ? error.message : null;
  if (error.isConversationBusy) return chatError('busy', detail);
  if (error.isProviderUnavailable) return chatError('provider_unavailable', detail);
  if (error.isUnreachable) return chatError('unreachable');
  const bridge =
    error.kind === 'api' && error.status === 409
      ? error.details?.find((entry) => entry.path === 'deviceBridge')?.message
      : undefined;
  if (bridge !== undefined) {
    const ask = (path: string) => error.details?.find((entry) => entry.path === path)?.message;
    const platform = DeviceBridgeViewQuery.shape.platform.safeParse(ask('deviceBridge.platform'));
    const kind = DeviceBridgeViewQuery.shape.kind.safeParse(ask('deviceBridge.kind'));
    return {
      ...chatError('rejected', detail),
      deviceBridge: bridge,
      deviceBridgeAsk: {
        ...(platform.success && platform.data !== undefined ? { platform: platform.data } : {}),
        ...(kind.success && kind.data !== undefined ? { kind: kind.data } : {}),
      },
    };
  }
  if (error.status === 404 || error.code === 'not_found') return chatError('not_found', detail);
  if (error.kind === 'api' && (error.status ?? 500) < 500) return chatError('rejected', detail);
  return chatError('failed', detail);
}

const isNotFound = (error: unknown) =>
  error instanceof ApiClientError && (error.status === 404 || error.code === 'not_found');

export type ActionResult = { ok: true } | { ok: false; error: ChatError };

export type SendResult =
  | {
      ok: true;
      conversationId: string;
      userMessageId: string;
      assistantMessageId: string | null;
    }
  | { ok: false; error: ChatError };

/* ---- State ---- */

export type ListFilter = 'active' | 'archived';
export type LoadStatus = 'idle' | 'loading' | 'ready' | 'error';
export type DetailStatus = LoadStatus | 'not_found';

/**
 * A message the user sent that the server has not confirmed yet. It is shown after the
 * conversation's messages; once the server accepts it, it is removed and the real user message
 * (same text, server id) takes its place. It lives in memory only: a reloaded page has no
 * pending send and never repeats one by itself.
 */
export interface PendingSend {
  /** Generated once per send and reused by every retry of it. Also the local id. */
  clientRequestId: string;
  /** Null: this send opens a new conversation. */
  conversationId: string | null;
  text: string;
  model: string | null;
  providerKind: ProviderKind | null;
  /**
   * Who runs the conversation this send opens. Absent: the server's default agent; null: a
   * plain chat without an agent. Not used for a send to an existing conversation.
   */
  agentId?: string | null;
  /**
   * K-391: the computer, device and test app picked by hand for the mobile test this send asks
   * for. Only for a send that opens a new conversation; every repeat of the send carries it.
   */
  device?: ConversationDeviceChoice;
  /** The agent question this message answers (`SendMessageRequest.questionId`). */
  questionId?: string;
  /**
   * The open question of the conversation's Jira issue this message answers
   * (`SendMessageRequest.jiraQuestionId`, K-150): `text` is the answer; the server words the
   * message that names the question.
   */
  jiraQuestionId?: string;
  createdAt: string;
  status: 'sending' | 'failed';
  error: ChatError | null;
}

/**
 * The last change of the agent that runs a conversation, as its event told it. The stored
 * carrier of `reason` is the reply's `handoff` part (`selectHandoffReason`); this only stands
 * in until that part has been read.
 */
export interface Handoff {
  fromAgentId: string | null;
  toAgentId: string | null;
  reason: string | null;
  at: string;
}

/**
 * A task selection (`POST /api/orchestration/select`) asked for in a conversation. It is one
 * real model call that takes 40–60 s; the conversation shows that it is waiting. The result is
 * the conversation's `selection` draft, read like every other draft, so nothing of it is kept
 * here once the call has succeeded.
 */
export interface SelectionRequest {
  task: string;
  startedAt: string;
  status: 'running' | 'failed';
  error: ChatError | null;
}

/** Key of the pending send that opens a new conversation (conversation ids are never empty). */
export const NEW_CONVERSATION_KEY = '';
const pendingKey = (conversationId: string | null) => conversationId ?? NEW_CONVERSATION_KEY;

export interface ChatState {
  /** Every conversation this client has read, by id. */
  conversations: Record<string, Conversation>;
  list: {
    filter: ListFilter;
    /** Conversations of the current filter, newest `updatedAt` first. */
    ids: string[];
    nextCursor: string | null;
    /** `updatedAt` of the oldest loaded row while more pages exist; older rows are not listed. */
    floor: string | null;
    status: LoadStatus;
    loadingMore: boolean;
    error: ChatError | null;
  };
  /** The open conversation; null on the new-conversation screen. */
  activeId: string | null;
  detail: {
    status: DetailStatus;
    /** Older messages exist on the server; see `loadOlderMessages`. */
    hasMore: boolean;
    loadingOlder: boolean;
    error: ChatError | null;
  };
  /** Messages of the open conversation, oldest first. Superseded messages are not listed. */
  messageIds: string[];
  messages: Record<string, Message>;
  /** At most one pending send per conversation, keyed by conversation id (`''` for a new one). */
  pending: Record<string, PendingSend>;
  /** Conversations with a retry or edit request in flight. */
  requesting: Record<string, true>;
  /** The last agent change seen for a conversation in this session, by conversation id. */
  handoffs: Record<string, Handoff>;
  /** Task selections running (or failed and not dismissed yet), by conversation id. */
  selections: Record<string, SelectionRequest>;
  /**
   * #653: replies whose provider is waiting to try a throttled call again, by message id. Live
   * only: the next piece of the reply (text, a tool call, its end) removes the entry.
   */
  retries: Record<string, MessageRetry>;
}

/** #653: which attempt the provider is waiting for, of how many. */
export interface MessageRetry {
  attempt: number;
  maxAttempts: number;
}

export interface SendInput {
  text: string;
  /** Defaults to the open conversation; null opens a new conversation. */
  conversationId?: string | null;
  model?: string;
  /** Only used when a new conversation is opened. */
  providerKind?: ProviderKind;
  /**
   * Only used when a new conversation is opened: the agent that runs it. Left out, the server
   * picks its default agent; null opens a plain chat without an agent.
   */
  agentId?: string | null;
  /** Only used when a new conversation is opened: the manual device choice (K-391). */
  device?: ConversationDeviceChoice;
  /** The open agent question this message answers; the server marks it answered. */
  questionId?: string;
  /** The Jira open question this message answers (K-150); the server keeps the answer. */
  jiraQuestionId?: string;
}

export interface ChatActions {
  /** Loads the first page of the list. `silent` keeps the current rows visible meanwhile. */
  loadConversations(options?: { silent?: boolean }): Promise<void>;
  loadMoreConversations(): Promise<void>;
  setListFilter(filter: ListFilter): Promise<void>;
  /** Opens a conversation and reads it; null shows the new-conversation screen. */
  openConversation(conversationId: string | null): Promise<void>;
  loadOlderMessages(): Promise<void>;

  /** Why a send to this conversation would be refused right now; null when it can go. */
  sendBlock(conversationId: string | null): ChatError | null;
  send(input: SendInput): Promise<SendResult>;
  /**
   * Sends a failed pending message again, with the same `clientRequestId`; after a device-bridge
   * refusal (K-391) with a new one, since the server answered that request.
   */
  retrySend(conversationId: string | null): Promise<SendResult>;
  /** Drops a failed pending message and returns its text (to put back into the composer). */
  discardSend(conversationId: string | null): string | null;

  /** Stops the reply in progress. */
  cancel(conversationId?: string): Promise<ActionResult>;
  /** Replaces the last assistant message of the open conversation with a new reply. */
  retryMessage(messageId: string, options?: { model?: string }): Promise<SendResult>;
  /** Replaces a user message of the open conversation, and everything after it. */
  editMessage(messageId: string, text: string, options?: { model?: string }): Promise<SendResult>;
  renameConversation(conversationId: string, title: string): Promise<ActionResult>;
  setArchived(conversationId: string, archived: boolean): Promise<ActionResult>;
  setModel(conversationId: string, model: string | null): Promise<ActionResult>;
  /**
   * Gives the conversation to another agent (null: plain chat). Refused with `busy` while a
   * reply is in progress, locally when that is known and by the server (409) otherwise.
   */
  setAgent(conversationId: string, agentId: string | null): Promise<ActionResult>;
  /**
   * Asks the router agent to pick agents and skills for `task`. A real model call (40–60 s);
   * `selections[conversationId]` says it is running. One at a time per conversation.
   */
  selectForTask(conversationId: string, task: string): Promise<ActionResult>;
  /** Removes a failed selection request from view. */
  dismissSelection(conversationId: string): void;
  deleteConversation(conversationId: string): Promise<ActionResult>;

  /* Inputs from the connection monitor; see `startChat`. */
  handleEvent(event: ExecutionEvent): void;
  handleDelta(delta: DeltaFrame): void;
  /** REST state may be stale: re-reads the list and the open conversation. */
  resync(): Promise<void>;
  /** Another server process answers: replies shown as streaming are read again. */
  handleBootChanged(): Promise<void>;
}

export type ChatStore = ChatState & ChatActions;

export interface ChatStoreOptions {
  api?: ChatApi;
  orchestration?: ChatOrchestrationApi;
  /** Must match the contract's `ClientRequestId`. */
  newRequestId?: () => string;
  /** Current time as an ISO timestamp. */
  now?: () => string;
  conversationPageSize?: number;
  messagePageSize?: number;
}

export const CONVERSATION_PAGE_SIZE = 50;
export const MESSAGE_PAGE_SIZE = 100;
/** Deltas held while their message is being read from REST; beyond this the oldest are dropped. */
const GAP_BUFFER_MAX = 400;
const ENDED_MAX = 500;

const initialState: ChatState = {
  conversations: {},
  list: {
    filter: 'active',
    ids: [],
    nextCursor: null,
    floor: null,
    status: 'idle',
    loadingMore: false,
    error: null,
  },
  activeId: null,
  detail: { status: 'idle', hasMore: false, loadingOlder: false, error: null },
  messageIds: [],
  messages: {},
  pending: {},
  requesting: {},
  handoffs: {},
  selections: {},
  retries: {},
};

/* ---- Pure helpers ---- */

const time = (timestamp: string) => Date.parse(timestamp);
const sameIds = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length && a.every((id, index) => id === b[index]);
const matchesFilter = (conversation: Conversation, filter: ListFilter) =>
  (conversation.archivedAt !== null) === (filter === 'archived');

function without<T>(record: Record<string, T>, keys: Iterable<string>): Record<string, T> {
  let next: Record<string, T> | undefined;
  for (const key of keys) {
    if (!Object.hasOwn(record, key)) continue;
    next ??= { ...record };
    delete next[key];
  }
  return next ?? record;
}

function listIds(
  conversations: Record<string, Conversation>,
  list: ChatState['list'],
  previous: string[],
): string[] {
  const floor = list.floor === null ? null : time(list.floor);
  const ids = Object.values(conversations)
    .filter(
      (conversation) =>
        matchesFilter(conversation, list.filter) &&
        (floor === null || time(conversation.updatedAt) >= floor),
    )
    .sort((a, b) => time(b.updatedAt) - time(a.updatedAt) || (a.id < b.id ? -1 : 1))
    .map((conversation) => conversation.id);
  return sameIds(ids, previous) ? previous : ids;
}

function withConversations(
  state: ChatState,
  conversations: Record<string, Conversation>,
  list: ChatState['list'] = state.list,
): Pick<ChatState, 'conversations' | 'list'> {
  const ids = listIds(conversations, list, state.list.ids);
  return { conversations, list: ids === list.ids ? list : { ...list, ids } };
}

function orderMessageIds(messages: Record<string, Message>, ids: string[]): string[] {
  return [...ids].sort((idA, idB) => {
    const a = messages[idA]!;
    const b = messages[idB]!;
    const byTime = time(a.createdAt) - time(b.createdAt);
    if (byTime !== 0) return byTime;
    // Same instant: a reply comes after the message it answers.
    if (a.replyTo === b.id) return 1;
    if (b.replyTo === a.id) return -1;
    if (a.role !== b.role) return a.role === 'user' ? -1 : b.role === 'user' ? 1 : 0;
    return idA < idB ? -1 : 1;
  });
}

/** Of two views of a streaming message, keeps for each text part the one that is further along. */
function furthestParts(local: Message['parts'], remote: Message['parts']): Message['parts'] {
  if (remote.length < local.length) return local;
  return remote.map((part, index) => {
    const mine = local[index];
    return mine?.type === 'text' &&
      part.type === 'text' &&
      mine.text.length > part.text.length &&
      mine.text.startsWith(part.text)
      ? mine
      : part;
  });
}

/**
 * Merges a message read from the server into the local one. A finished message never goes back
 * to streaming (the snapshot was older than the event that finished it), and a streaming
 * message never loses text it already received through deltas.
 */
export function mergeMessage(local: Message | undefined, remote: Message): Message {
  if (local === undefined) return remote;
  if (remote.status !== 'streaming') return remote;
  if (local.status !== 'streaming') return local;
  return { ...remote, parts: furthestParts(local.parts, remote.parts) };
}

export type DeltaPlacement =
  | { kind: 'append'; message: Message }
  /** Already have this text. */
  | { kind: 'duplicate' }
  /** Text before this piece is missing (or does not line up): read the message from REST. */
  | { kind: 'gap' };

/**
 * The contract's offset rule (`transport.ts`): the piece starts at `offset` of
 * `parts[partIndex].text`. Equal to what we have: append. Beyond it: something was lost. Before
 * it: repeated; only the part past our end, if any, is new.
 */
export function placeDelta(message: Message, delta: DeltaFrame): DeltaPlacement {
  const { parts } = message;
  if (delta.partIndex > parts.length) return { kind: 'gap' };
  const part = parts[delta.partIndex];
  if (part !== undefined && part.type !== 'text') return { kind: 'gap' };
  const current = part?.text ?? '';
  let addition = delta.text;
  if (delta.offset > current.length) return { kind: 'gap' };
  if (delta.offset < current.length) {
    const overlap = current.length - delta.offset;
    if (delta.text.length <= overlap) return { kind: 'duplicate' };
    if (current.slice(delta.offset) !== delta.text.slice(0, overlap)) return { kind: 'gap' };
    addition = delta.text.slice(overlap);
  }
  if (addition === '' && part !== undefined) return { kind: 'duplicate' };
  const next = parts.slice();
  next[delta.partIndex] = { type: 'text', text: current + addition };
  return { kind: 'append', message: { ...message, parts: next } };
}

/* ---- Store ---- */

export function createChatStore(options: ChatStoreOptions = {}) {
  const api = options.api ?? defaultApi;
  const orchestration = options.orchestration ?? orchestrationApi;
  const newRequestId = options.newRequestId ?? (() => crypto.randomUUID());
  const now = options.now ?? (() => new Date().toISOString());
  const conversationPageSize = options.conversationPageSize ?? CONVERSATION_PAGE_SIZE;
  const messagePageSize = options.messagePageSize ?? MESSAGE_PAGE_SIZE;

  /** In-flight single-message reads, by message id. */
  const messageFetches = new Map<string, Promise<void>>();
  /**
   * Replies a part was announced for while our own request was still being answered (#576): the
   * answer may predate the part, and with a question that waits inside its call (K-352) nothing
   * else follows to bring it.
   */
  const partsAnnouncedEarly = new Set<string>();
  /** Deltas that could not be placed yet, by message id. */
  const gapBuffers = new Map<string, DeltaFrame[]>();
  /** Request ids of retry/edit calls that have not succeeded yet, so a repeat reuses them. */
  const operationIds = new Map<string, string>();
  /**
   * Replies whose end event has been seen. An answer to a send can arrive after its reply
   * already ended; its snapshot ("streaming") must not bring the reply back to life.
   */
  const ended = new Set<string>();
  /** Conversations changed by something else while a list page was being read. */
  let touchedDuringList: Set<string> | null = null;
  let listToken = 0;
  let detailToken = 0;

  return create<ChatStore>((set, get) => {
    const touch = (conversationId: string) => touchedDuringList?.add(conversationId);

    function upsertConversation(state: ChatState, conversation: Conversation) {
      return withConversations(state, { ...state.conversations, [conversation.id]: conversation });
    }

    function patchConversation(
      state: ChatState,
      conversationId: string,
      change: (conversation: Conversation) => Partial<Conversation>,
    ): Partial<ChatState> {
      const conversation = state.conversations[conversationId];
      if (conversation === undefined) return {};
      return upsertConversation(state, { ...conversation, ...change(conversation) });
    }

    const laterOf = (a: string, b: string) => (time(b) > time(a) ? b : a);

    /** #653: the reply went on (or ended): its "waiting to try again" line is over. */
    function clearRetry(messageId: string) {
      if (get().retries[messageId] === undefined) return;
      set((state) => {
        const { [messageId]: _over, ...retries } = state.retries;
        return { retries };
      });
    }

    function forgetConversation(state: ChatState, conversationId: string): Partial<ChatState> {
      const next: Partial<ChatState> = {
        ...withConversations(state, without(state.conversations, [conversationId])),
        pending: without(state.pending, [conversationId]),
        requesting: without(state.requesting, [conversationId]),
        handoffs: without(state.handoffs, [conversationId]),
        selections: without(state.selections, [conversationId]),
      };
      if (state.activeId === conversationId) {
        next.detail = { status: 'not_found', hasMore: false, loadingOlder: false, error: null };
        next.messageIds = [];
        next.messages = {};
      }
      return next;
    }

    function removeMessages(state: ChatState, ids: readonly string[]): Partial<ChatState> {
      const gone = ids.filter((id) => state.messages[id] !== undefined);
      if (gone.length === 0) return {};
      const drop = new Set(gone);
      return {
        messages: without(state.messages, gone),
        messageIds: state.messageIds.filter((id) => !drop.has(id)),
      };
    }

    /** Merges messages of the open conversation by id. */
    function applyMessages(state: ChatState, incoming: readonly Message[]): Partial<ChatState> {
      const messages = { ...state.messages };
      let ids = state.messageIds;
      let reorder = false;
      for (const message of incoming) {
        if (message.conversationId !== state.activeId) continue;
        if (message.supersededAt !== null) {
          if (messages[message.id] !== undefined) {
            delete messages[message.id];
            ids = ids.filter((id) => id !== message.id);
          }
          continue;
        }
        const local = messages[message.id];
        const merged = mergeMessage(local, message);
        messages[message.id] = merged;
        if (local === undefined) ids = [...ids, message.id];
        if (local === undefined || local.createdAt !== merged.createdAt) reorder = true;
      }
      if (reorder) {
        const ordered = orderMessageIds(messages, ids);
        ids = sameIds(ordered, state.messageIds) ? state.messageIds : ordered;
      }
      const next: Partial<ChatState> = { messages, messageIds: ids };
      // A finished reply frees its conversation even if the event that says so is still on its way.
      const active = state.activeId === null ? undefined : state.conversations[state.activeId];
      const running = active?.activeMessageId;
      if (active && running && messages[running] && messages[running].status !== 'streaming') {
        Object.assign(next, upsertConversation(state, { ...active, activeMessageId: null }));
      }
      return next;
    }

    function bufferDelta(delta: DeltaFrame) {
      const buffer = gapBuffers.get(delta.messageId) ?? [];
      buffer.push(delta);
      if (buffer.length > GAP_BUFFER_MAX) buffer.shift();
      gapBuffers.set(delta.messageId, buffer);
    }

    /** Places the deltas that arrived while their message was being read. Never reads again. */
    function replayBuffered(messageId: string) {
      const buffer = gapBuffers.get(messageId);
      if (buffer === undefined) return;
      gapBuffers.delete(messageId);
      buffer.sort((a, b) => a.partIndex - b.partIndex || a.offset - b.offset);
      for (const delta of buffer) placeIncoming(delta, true);
    }

    function placeIncoming(delta: DeltaFrame, replayed: boolean) {
      const state = get();
      if (delta.conversationId !== state.activeId || state.detail.status !== 'ready') return;
      const message = state.messages[delta.messageId];
      if (message === undefined) {
        if (replayed) return;
        bufferDelta(delta);
        // Our own send is about to answer with this message; otherwise ask for it.
        const awaited =
          state.pending[delta.conversationId]?.status === 'sending' ||
          state.requesting[delta.conversationId] === true;
        if (!awaited) void readMessage(delta.conversationId, delta.messageId);
        return;
      }
      if (message.status !== 'streaming') return;
      const placed = placeDelta(message, delta);
      if (placed.kind === 'append') {
        // Only this message's object changes: components subscribed to other messages, or to
        // the id list, are not re-rendered by a token.
        set((current) =>
          current.messages[delta.messageId] === message
            ? { messages: { ...current.messages, [delta.messageId]: placed.message } }
            : {},
        );
      } else if (placed.kind === 'gap' && !replayed) {
        bufferDelta(delta);
        void readMessage(delta.conversationId, delta.messageId);
      }
    }

    /**
     * Reads one message from REST and merges it. One read per message at a time; `fresh` asks
     * for a read that starts after this call (the one in flight may predate what just happened).
     */
    function readMessage(conversationId: string, messageId: string, fresh = false): Promise<void> {
      const running = messageFetches.get(messageId);
      if (running !== undefined) {
        return fresh ? running.then(() => readMessage(conversationId, messageId)) : running;
      }
      const read = (async () => {
        let ok = false;
        try {
          const { data } = await api.getMessage(conversationId, messageId);
          if (get().activeId === conversationId) {
            set((state) => applyMessages(state, [data]));
          }
          ok = true;
        } catch (error) {
          if (isNotFound(error) && get().activeId === conversationId) {
            set((state) => removeMessages(state, [messageId]));
          }
        } finally {
          messageFetches.delete(messageId);
          if (ok) replayBuffered(messageId);
          else gapBuffers.delete(messageId);
        }
      })();
      messageFetches.set(messageId, read);
      return read;
    }

    /**
     * A part that is not text was added to a reply or changed state. Only a reply that is on
     * screen and still running is read: a finished one was read in full when it ended, and
     * the answer to our own request in flight brings the reply with it.
     */
    function refreshPart(conversationId: string, messageId: string) {
      const state = get();
      if (state.messages[messageId] === undefined) {
        // Not in the store yet (our own request may bring it, without this part): see `accept`.
        if (partsAnnouncedEarly.size > 200) partsAnnouncedEarly.clear();
        partsAnnouncedEarly.add(messageId);
      }
      if (state.activeId !== conversationId || state.detail.status !== 'ready') return;
      const message = state.messages[messageId];
      if (message === undefined) {
        const awaited =
          state.pending[conversationId]?.status === 'sending' ||
          state.requesting[conversationId] === true;
        if (!awaited) void readMessage(conversationId, messageId);
        return;
      }
      if (message.status === 'streaming') void readMessage(conversationId, messageId, true);
    }

    /** Reads one conversation (without its history) into the cache and the list. */
    async function readConversation(conversationId: string): Promise<void> {
      try {
        const { data } = await api.getConversation(conversationId, { limit: 1 });
        touch(conversationId);
        set((state) => upsertConversation(state, data.conversation));
      } catch (error) {
        if (isNotFound(error)) set((state) => forgetConversation(state, conversationId));
      }
    }

    function mergeDetail(state: ChatState, data: ConversationDetail): Partial<ChatState> {
      const window = data.messages.filter((message) => message.supersededAt === null);
      const inWindow = new Set(window.map((message) => message.id));
      const oldest = window[0] ? time(window[0].createdAt) : Infinity;
      const newest = window.length > 0 ? time(window.at(-1)!.createdAt) : -Infinity;
      // Local messages the snapshot does not list: older ones were paged in earlier and newer
      // ones arrived after it was taken. Inside its range, a missing message was superseded.
      const kept = state.messageIds.filter((id) => {
        if (inWindow.has(id)) return true;
        const created = time(state.messages[id]!.createdAt);
        return window.length > 0 && (created < oldest || created > newest);
      });
      const keptOlder = kept.some((id) => time(state.messages[id]!.createdAt) < oldest);
      const base: ChatState = {
        ...state,
        ...upsertConversation(state, data.conversation),
        messageIds: kept,
        messages: Object.fromEntries(kept.map((id) => [id, state.messages[id]!])),
      };
      return {
        ...base,
        ...applyMessages(base, window),
        detail: {
          status: 'ready',
          hasMore: keptOlder ? state.detail.hasMore : data.hasMore,
          loadingOlder: false,
          error: null,
        },
      };
    }

    async function loadDetail(conversationId: string, silent: boolean): Promise<void> {
      const token = ++detailToken;
      const current = () => token === detailToken && get().activeId === conversationId;
      if (!silent) {
        set({ detail: { status: 'loading', hasMore: false, loadingOlder: false, error: null } });
      }
      try {
        const { data } = await api.getConversation(conversationId, { limit: messagePageSize });
        touch(conversationId);
        if (!current()) return;
        set((state) => mergeDetail(state, data));
        for (const messageId of [...gapBuffers.keys()]) replayBuffered(messageId);
      } catch (error) {
        if (!current()) return;
        if (isNotFound(error)) {
          set((state) => forgetConversation(state, conversationId));
        } else if (!silent) {
          set({
            detail: {
              status: 'error',
              hasMore: false,
              loadingOlder: false,
              error: toChatError(error),
            },
          });
        }
        // A failed silent refresh keeps what is shown; the next sync tries again.
      }
    }

    function sendBlock(conversationId: string | null): ChatError | null {
      const state = get();
      if (state.pending[pendingKey(conversationId)]?.status === 'sending') {
        return chatError('sending');
      }
      if (conversationId === null) return null;
      if (state.requesting[conversationId]) return chatError('sending');
      if (state.conversations[conversationId]?.activeMessageId) return chatError('busy');
      return null;
    }

    /** The server accepted a send, retry or edit: its three records replace what we guessed. */
    function accept(data: SendAccepted, pending?: PendingSend) {
      touch(data.conversation.id);
      // The reply ended before this answer arrived: the answer's snapshot of it is out of date.
      const overtaken =
        ended.has(data.assistantMessage.id) && data.assistantMessage.status === 'streaming';
      const conversation =
        overtaken && data.conversation.activeMessageId === data.assistantMessage.id
          ? { ...data.conversation, activeMessageId: null }
          : data.conversation;
      set((state) => {
        let next: ChatState = { ...state, ...upsertConversation(state, conversation) };
        if (pending !== undefined) {
          const key = pendingKey(pending.conversationId);
          if (next.pending[key]?.clientRequestId === pending.clientRequestId) {
            next = { ...next, pending: without(next.pending, [key]) };
          }
          // A new conversation opens in place, unless the user has gone elsewhere meanwhile.
          if (pending.conversationId === null && next.activeId === null) {
            next = {
              ...next,
              activeId: data.conversation.id,
              detail: { status: 'ready', hasMore: false, loadingOlder: false, error: null },
              messageIds: [],
              messages: {},
            };
          }
        }
        if (next.activeId === data.conversation.id && next.detail.status === 'ready') {
          next = { ...next, ...applyMessages(next, [data.userMessage, data.assistantMessage]) };
        }
        return next;
      });
      replayBuffered(data.assistantMessage.id);
      const early = partsAnnouncedEarly.delete(data.assistantMessage.id);
      if (overtaken) {
        if (get().activeId === conversation.id) {
          void readMessage(conversation.id, data.assistantMessage.id, true);
        }
        void readConversation(conversation.id);
      } else if (early && get().activeId === conversation.id) {
        // A part was announced before this answer arrived; the answer may not hold it.
        void readMessage(conversation.id, data.assistantMessage.id, true);
      }
    }

    /** After a refused or lost request, what the server says about the conversation decides. */
    function refreshConversation(conversationId: string) {
      if (get().activeId === conversationId) void loadDetail(conversationId, true);
      else void readConversation(conversationId);
    }

    async function dispatchSend(pending: PendingSend): Promise<SendResult> {
      const { clientRequestId, conversationId, text } = pending;
      const key = pendingKey(conversationId);
      try {
        const model = pending.model === null ? {} : { model: pending.model };
        const { data } =
          conversationId === null
            ? await api.createConversation({
                text,
                clientRequestId,
                ...model,
                ...(pending.providerKind === null ? {} : { providerKind: pending.providerKind }),
                ...(pending.agentId === undefined ? {} : { agentId: pending.agentId }),
                ...(pending.device === undefined ? {} : { device: pending.device }),
              })
            : await api.sendMessage(conversationId, {
                text,
                clientRequestId,
                ...model,
                ...(pending.questionId === undefined ? {} : { questionId: pending.questionId }),
                ...(pending.jiraQuestionId === undefined
                  ? {}
                  : { jiraQuestionId: pending.jiraQuestionId }),
              });
        accept(data, pending);
        return {
          ok: true,
          conversationId: data.conversation.id,
          userMessageId: data.userMessage.id,
          assistantMessageId: data.assistantMessage.id,
        };
      } catch (cause) {
        // A lost answer leaves the send pending as failed. Repeating it (`retrySend`) is safe:
        // the server answers a known `clientRequestId` with the first result and starts no
        // second reply.
        const error = toChatError(cause);
        set((state) =>
          state.pending[key]?.clientRequestId === clientRequestId
            ? { pending: { ...state.pending, [key]: { ...pending, status: 'failed', error } } }
            : {},
        );
        if (conversationId !== null && error.reason !== 'unreachable') {
          refreshConversation(conversationId);
        }
        return { ok: false, error };
      }
    }

    /** Retry and edit: one request per conversation, with a request id that survives a repeat. */
    async function replaceMessage(
      operation: string,
      messageId: string,
      call: (conversationId: string, clientRequestId: string) => Promise<{ data: SendAccepted }>,
      superseded: (state: ChatState, data: SendAccepted) => string[],
    ): Promise<SendResult> {
      const state = get();
      const conversationId = state.activeId;
      const message = state.messages[messageId];
      if (conversationId === null || message === undefined) {
        return { ok: false, error: chatError('not_found') };
      }
      const blocked = sendBlock(conversationId);
      if (blocked !== null) return { ok: false, error: blocked };
      const clientRequestId = operationIds.get(operation) ?? newRequestId();
      operationIds.set(operation, clientRequestId);
      set((current) => ({ requesting: { ...current.requesting, [conversationId]: true } }));
      try {
        const { data } = await call(conversationId, clientRequestId);
        operationIds.delete(operation);
        if (get().activeId === conversationId) {
          set((current) => removeMessages(current, superseded(current, data)));
        }
        set((current) => ({ requesting: without(current.requesting, [conversationId]) }));
        accept(data);
        return {
          ok: true,
          conversationId,
          userMessageId: data.userMessage.id,
          assistantMessageId: data.assistantMessage.id,
        };
      } catch (cause) {
        const error = toChatError(cause);
        // Only a lost request may be repeated under the same id; a refused one starts over.
        if (error.reason !== 'unreachable') {
          operationIds.delete(operation);
          refreshConversation(conversationId);
        }
        set((current) => ({ requesting: without(current.requesting, [conversationId]) }));
        return { ok: false, error };
      }
    }

    async function updateConversation(
      conversationId: string,
      patch: UpdateConversationRequest,
    ): Promise<ActionResult> {
      try {
        const { data } = await api.updateConversation(conversationId, patch);
        touch(conversationId);
        set((state) => upsertConversation(state, data));
        return { ok: true };
      } catch (cause) {
        if (isNotFound(cause)) set((state) => forgetConversation(state, conversationId));
        return { ok: false, error: toChatError(cause) };
      }
    }

    /** A reply ended: apply what the event says now, then read the final text. */
    function finishMessage(
      event: ExecutionEvent,
      conversationId: string,
      messageId: string,
      change: Partial<Message>,
    ) {
      touch(conversationId);
      clearRetry(messageId);
      ended.add(messageId);
      if (ended.size > ENDED_MAX) ended.delete(ended.values().next().value!);
      set((state) => {
        const next: Partial<ChatState> = patchConversation(state, conversationId, (conversation) =>
          conversation.activeMessageId === messageId ? { activeMessageId: null } : {},
        );
        const message = state.activeId === conversationId ? state.messages[messageId] : undefined;
        if (message?.status === 'streaming') {
          next.messages = {
            ...state.messages,
            [messageId]: { ...message, completedAt: event.timestamp, ...change },
          };
        }
        return next;
      });
      const state = get();
      if (state.activeId === conversationId && state.detail.status === 'ready') {
        // The last deltas may have been lost without leaving a gap to notice.
        void readMessage(conversationId, messageId, true);
      }
    }

    return {
      ...initialState,

      async loadConversations({ silent = false } = {}) {
        const token = ++listToken;
        const { filter } = get().list;
        const touched = new Set<string>();
        touchedDuringList = touched;
        if (!silent || get().list.status !== 'ready') {
          set((state) => ({ list: { ...state.list, status: 'loading', error: null } }));
        }
        try {
          const { data } = await api.listConversations({
            archived: filter === 'archived',
            limit: conversationPageSize,
          });
          if (token !== listToken) return;
          set((state) => {
            const floor = data.nextCursor === null ? null : (data.items.at(-1)?.updatedAt ?? null);
            const fresh = new Set(data.items.map((conversation) => conversation.id));
            const conversations: Record<string, Conversation> = {};
            for (const conversation of Object.values(state.conversations)) {
              // Inside the page's range but not on the page: deleted (or moved to the other
              // filter) while we were not listening.
              const covered =
                matchesFilter(conversation, filter) &&
                (floor === null || time(conversation.updatedAt) >= time(floor));
              const keep =
                !covered ||
                fresh.has(conversation.id) ||
                touched.has(conversation.id) ||
                conversation.id === state.activeId ||
                state.pending[conversation.id] !== undefined;
              if (keep) conversations[conversation.id] = conversation;
            }
            for (const conversation of data.items) {
              if (!touched.has(conversation.id) || conversations[conversation.id] === undefined) {
                conversations[conversation.id] = conversation;
              }
            }
            return withConversations(state, conversations, {
              ...state.list,
              nextCursor: data.nextCursor,
              floor,
              status: 'ready',
              loadingMore: false,
              error: null,
            });
          });
        } catch (error) {
          if (token !== listToken) return;
          if (silent && get().list.status === 'ready') return;
          set((state) => ({
            list: { ...state.list, status: 'error', error: toChatError(error) },
          }));
        } finally {
          if (touchedDuringList === touched) touchedDuringList = null;
        }
      },

      async loadMoreConversations() {
        const { list } = get();
        if (list.status !== 'ready' || list.nextCursor === null || list.loadingMore) return;
        const token = listToken;
        set((state) => ({ list: { ...state.list, loadingMore: true } }));
        try {
          const { data } = await api.listConversations({
            archived: list.filter === 'archived',
            limit: conversationPageSize,
            cursor: list.nextCursor,
          });
          if (token !== listToken) return;
          set((state) => {
            const conversations = { ...state.conversations };
            // A row that changed since it was listed is already cached in its newer form.
            for (const conversation of data.items) conversations[conversation.id] ??= conversation;
            return withConversations(state, conversations, {
              ...state.list,
              nextCursor: data.nextCursor,
              floor:
                data.nextCursor === null
                  ? null
                  : (data.items.at(-1)?.updatedAt ?? state.list.floor),
              loadingMore: false,
              error: null,
            });
          });
        } catch (error) {
          if (token !== listToken) return;
          set((state) => ({
            list: { ...state.list, loadingMore: false, error: toChatError(error) },
          }));
        }
      },

      async setListFilter(filter) {
        if (get().list.filter === filter) return;
        listToken += 1;
        set((state) => ({
          list: { ...initialState.list, filter, status: 'loading', ids: state.list.ids },
        }));
        set((state) => withConversations(state, state.conversations));
        await get().loadConversations();
      },

      async openConversation(conversationId) {
        const state = get();
        if (state.activeId === conversationId && state.detail.status === 'ready') return;
        detailToken += 1;
        gapBuffers.clear();
        set({
          activeId: conversationId,
          detail: {
            status: conversationId === null ? 'idle' : 'loading',
            hasMore: false,
            loadingOlder: false,
            error: null,
          },
          messageIds: [],
          messages: {},
        });
        if (conversationId !== null) await loadDetail(conversationId, false);
      },

      async loadOlderMessages() {
        const { activeId, detail, messageIds } = get();
        const before = messageIds[0];
        if (activeId === null || before === undefined) return;
        if (detail.status !== 'ready' || !detail.hasMore || detail.loadingOlder) return;
        const token = detailToken;
        const current = () => token === detailToken && get().activeId === activeId;
        set((state) => ({ detail: { ...state.detail, loadingOlder: true } }));
        try {
          const { data } = await api.listMessages(activeId, { before, limit: messagePageSize });
          if (!current()) return;
          set((state) => ({
            ...applyMessages(state, data.items),
            detail: { ...state.detail, hasMore: data.hasMore, loadingOlder: false, error: null },
          }));
        } catch (error) {
          if (!current()) return;
          set((state) => ({
            detail: { ...state.detail, loadingOlder: false, error: toChatError(error) },
          }));
        }
      },

      sendBlock,

      async send(input) {
        const conversationId =
          input.conversationId === undefined ? get().activeId : input.conversationId;
        const text = input.text.trim();
        if (text === '') return { ok: false, error: chatError('empty') };
        if (text.length > MESSAGE_TEXT_MAX) return { ok: false, error: chatError('too_long') };
        const blocked = sendBlock(conversationId);
        if (blocked !== null) return { ok: false, error: blocked };

        const pending: PendingSend = {
          clientRequestId: newRequestId(),
          conversationId,
          text,
          model: input.model ?? null,
          providerKind: input.providerKind ?? null,
          ...(conversationId === null && input.agentId !== undefined
            ? { agentId: input.agentId }
            : {}),
          ...(conversationId === null && input.device !== undefined
            ? { device: input.device }
            : {}),
          ...(conversationId !== null && input.questionId !== undefined
            ? { questionId: input.questionId }
            : {}),
          ...(conversationId !== null && input.jiraQuestionId !== undefined
            ? { jiraQuestionId: input.jiraQuestionId }
            : {}),
          createdAt: now(),
          status: 'sending',
          error: null,
        };
        set((current) => ({
          pending: { ...current.pending, [pendingKey(conversationId)]: pending },
        }));
        return dispatchSend(pending);
      },

      async retrySend(conversationId) {
        const key = pendingKey(conversationId);
        const failed = get().pending[key];
        if (failed === undefined) return { ok: false, error: chatError('not_found') };
        if (failed.status === 'sending') return { ok: false, error: chatError('sending') };
        // No local "busy" check: when only the answer was lost, the reply in progress is this
        // very send's, and the server answers the repeated request id with it.
        // K-391: a device-bridge refusal is the server's own answer to this request id (the turn
        // is on record as not started), so the same id would only be answered with that again.
        // Asking again is a new request. A lost answer keeps its id, as before.
        const refused = failed.error?.deviceBridge !== undefined;
        const pending: PendingSend = {
          ...failed,
          ...(refused ? { clientRequestId: newRequestId() } : {}),
          status: 'sending',
          error: null,
        };
        set((state) => ({ pending: { ...state.pending, [key]: pending } }));
        return dispatchSend(pending);
      },

      discardSend(conversationId) {
        const key = pendingKey(conversationId);
        const pending = get().pending[key];
        if (pending === undefined || pending.status === 'sending') return null;
        set((state) => ({ pending: without(state.pending, [key]) }));
        return pending.text;
      },

      async cancel(conversationId) {
        const id = conversationId ?? get().activeId;
        if (id === null) return { ok: false, error: chatError('not_found') };
        const running = get().conversations[id]?.activeMessageId ?? null;
        try {
          const { data } = await api.cancelConversation(id);
          touch(id);
          set((state) => upsertConversation(state, data.conversation));
          // The `message.cancelled` event follows; the read covers a stream that is not up.
          if (running !== null && get().activeId === id) void readMessage(id, running, true);
          return { ok: true };
        } catch (cause) {
          if (isNotFound(cause)) set((state) => forgetConversation(state, id));
          return { ok: false, error: toChatError(cause) };
        }
      },

      retryMessage(messageId, { model } = {}) {
        return replaceMessage(
          `retry:${messageId}`,
          messageId,
          (conversationId, clientRequestId) =>
            api.retryMessage(conversationId, messageId, {
              clientRequestId,
              ...(model === undefined ? {} : { model }),
            }),
          () => [messageId],
        );
      },

      async editMessage(messageId, rawText, { model } = {}) {
        const text = rawText.trim();
        if (text === '') return { ok: false, error: chatError('empty') };
        if (text.length > MESSAGE_TEXT_MAX) return { ok: false, error: chatError('too_long') };
        return replaceMessage(
          `edit:${messageId}:${text}`,
          messageId,
          (conversationId, clientRequestId) =>
            api.editMessage(conversationId, messageId, {
              text,
              clientRequestId,
              ...(model === undefined ? {} : { model }),
            }),
          // The edited message and everything after it, except the two that replace them.
          (state, data) => {
            const from = state.messageIds.indexOf(messageId);
            if (from === -1) return [];
            return state.messageIds
              .slice(from)
              .filter((id) => id !== data.userMessage.id && id !== data.assistantMessage.id);
          },
        );
      },

      async renameConversation(conversationId, rawTitle) {
        const title = rawTitle.trim();
        if (title === '') return { ok: false, error: chatError('empty') };
        if (title.length > CONVERSATION_TITLE_MAX) {
          return { ok: false, error: chatError('rejected') };
        }
        return updateConversation(conversationId, { title });
      },

      setArchived: (conversationId, archived) => updateConversation(conversationId, { archived }),

      setModel: (conversationId, model) => updateConversation(conversationId, { model }),

      async setAgent(conversationId, agentId) {
        // The server refuses this while a reply runs; say so without asking when it is known.
        const blocked = sendBlock(conversationId);
        if (blocked !== null) return { ok: false, error: blocked };
        try {
          const conversation = await orchestration.setConversationAgent(conversationId, agentId);
          touch(conversationId);
          set((state) => upsertConversation(state, conversation));
          return { ok: true };
        } catch (cause) {
          if (isNotFound(cause)) set((state) => forgetConversation(state, conversationId));
          const error = toChatError(cause);
          // Busy after all: a reply started that this client had not heard of yet.
          if (error.reason === 'busy') refreshConversation(conversationId);
          return { ok: false, error };
        }
      },

      async selectForTask(conversationId, rawTask) {
        const task = rawTask.trim();
        if (task === '') return { ok: false, error: chatError('empty') };
        if (task.length > MESSAGE_TEXT_MAX) return { ok: false, error: chatError('too_long') };
        if (get().selections[conversationId]?.status === 'running') {
          return { ok: false, error: chatError('sending') };
        }
        const request: SelectionRequest = {
          task,
          startedAt: now(),
          status: 'running',
          error: null,
        };
        set((state) => ({ selections: { ...state.selections, [conversationId]: request } }));
        const mine = (state: ChatState) => state.selections[conversationId] === request;
        try {
          // The result is the conversation's `selection` draft; `workspace.draft.updated`
          // announces it and the draft is read from REST by whoever shows it.
          await orchestration.select({ task, conversationId });
          set((state) =>
            mine(state) ? { selections: without(state.selections, [conversationId]) } : {},
          );
          return { ok: true };
        } catch (cause) {
          // 409 `conflict` here means the server already runs as many agents as it allows.
          const error = isConflict(cause)
            ? chatError('select_capacity', cause.message)
            : toChatError(cause);
          set((state) =>
            mine(state)
              ? {
                  selections: {
                    ...state.selections,
                    [conversationId]: { ...request, status: 'failed', error },
                  },
                }
              : {},
          );
          return { ok: false, error };
        }
      },

      dismissSelection(conversationId) {
        if (get().selections[conversationId]?.status !== 'failed') return;
        set((state) => ({ selections: without(state.selections, [conversationId]) }));
      },

      async deleteConversation(conversationId) {
        try {
          await api.deleteConversation(conversationId);
        } catch (cause) {
          // Already gone is what was asked for.
          if (!isNotFound(cause)) return { ok: false, error: toChatError(cause) };
        }
        set((state) => forgetConversation(state, conversationId));
        return { ok: true };
      },

      handleEvent(event) {
        switch (event.type) {
          case 'conversation.created':
            if (get().conversations[event.payload.conversationId] === undefined) {
              void readConversation(event.payload.conversationId);
            }
            return;
          case 'conversation.updated':
            void readConversation(event.payload.conversationId);
            return;
          case 'conversation.deleted':
            touch(event.payload.conversationId);
            set((state) => forgetConversation(state, event.payload.conversationId));
            return;
          case 'message.created': {
            const { conversationId, messageId, role } = event.payload;
            touch(conversationId);
            set((state) =>
              patchConversation(state, conversationId, (conversation) => ({
                updatedAt: laterOf(conversation.updatedAt, event.timestamp),
              })),
            );
            const state = get();
            if (state.activeId !== conversationId || state.detail.status !== 'ready') return;
            if (state.messages[messageId] !== undefined) return;
            // Our own send in flight answers with this very message.
            const ours = role === 'user' && state.pending[conversationId]?.status === 'sending';
            if (!ours && !state.requesting[conversationId]) {
              void readMessage(conversationId, messageId);
            }
            return;
          }
          case 'message.started': {
            const { conversationId, messageId, replyTo } = event.payload;
            touch(conversationId);
            set((state) => {
              const known = state.activeId === conversationId && state.messages[messageId];
              // Replayed after the reply already ended: nothing is running.
              if (known && known.status !== 'streaming') return {};
              const next: Partial<ChatState> = patchConversation(
                state,
                conversationId,
                (conversation) => ({
                  activeMessageId: messageId,
                  updatedAt: laterOf(conversation.updatedAt, event.timestamp),
                }),
              );
              const awaited =
                state.pending[conversationId]?.status === 'sending' ||
                state.requesting[conversationId] === true;
              if (
                state.activeId !== conversationId ||
                state.detail.status !== 'ready' ||
                known ||
                awaited
              ) {
                return next;
              }
              // Everything the event states about the new reply; its text follows as deltas.
              const started: Message = {
                id: messageId,
                conversationId,
                role: 'assistant',
                status: 'streaming',
                parts: [],
                replyTo,
                model: null,
                error: null,
                stopReason: null,
                usage: null,
                supersededAt: null,
                // The provider reports it later; the read at the end of the reply carries it.
                sessionMode: null,
                // The agent that runs the conversation answers it (a handoff asked for in a
                // reply takes effect only once that reply has ended). The run id follows
                // with the first read.
                agentId: state.conversations[conversationId]?.agentId ?? null,
                agentRunId: null,
                createdAt: event.timestamp,
                completedAt: null,
              };
              return { ...next, ...applyMessages({ ...state, ...next }, [started]) };
            });
            return;
          }
          case 'message.completed':
            finishMessage(event, event.payload.conversationId, event.payload.messageId, {
              status: 'completed',
              stopReason: event.payload.stopReason,
              usage: event.payload.usage,
            });
            return;
          case 'message.failed':
            finishMessage(event, event.payload.conversationId, event.payload.messageId, {
              status: 'failed',
              error: event.payload.error,
            });
            return;
          case 'message.retrying': {
            // #653: shown on the reply in progress of the open conversation only.
            const { conversationId, messageId, attempt, maxAttempts } = event.payload;
            const state = get();
            if (state.activeId !== conversationId || ended.has(messageId)) return;
            const known = state.messages[messageId];
            if (known !== undefined && known.status !== 'streaming') return;
            set({ retries: { ...state.retries, [messageId]: { attempt, maxAttempts } } });
            return;
          }
          case 'message.cancelled':
            // `shutdown`: the server stopped while the reply was running; it stores the reply as
            // interrupted and announces it when it starts again.
            finishMessage(event, event.payload.conversationId, event.payload.messageId, {
              status: event.payload.reason === 'shutdown' ? 'interrupted' : 'cancelled',
            });
            return;
          case 'message.superseded': {
            const { conversationId, messageIds } = event.payload;
            for (const messageId of messageIds) {
              gapBuffers.delete(messageId);
              clearRetry(messageId);
            }
            set((state) =>
              state.activeId === conversationId ? removeMessages(state, messageIds) : {},
            );
            return;
          }
          case 'tool.started':
          case 'tool.completed':
          case 'tool.failed':
          case 'tool.denied':
          case 'question.asked':
          case 'agent.run.started': {
            // A part of the reply appeared or changed state; the event does not carry it.
            const { conversationId, messageId } = event.payload;
            if (messageId !== null) clearRetry(messageId);
            if (conversationId !== null && messageId !== null) {
              refreshPart(conversationId, messageId);
            }
            return;
          }
          case 'workspace.draft.updated': {
            // The event names the conversation only: the draft belongs to the reply in
            // progress there (a selection made outside a reply adds no part to any message).
            const { conversationId } = event.payload;
            const running = get().conversations[conversationId]?.activeMessageId ?? null;
            if (running !== null) refreshPart(conversationId, running);
            return;
          }
          case 'conversation.handoff': {
            const { conversationId, fromAgentId, toAgentId, reason } = event.payload;
            touch(conversationId);
            set((state) => ({
              ...patchConversation(state, conversationId, () => ({ agentId: toAgentId })),
              handoffs: {
                ...state.handoffs,
                [conversationId]: { fromAgentId, toAgentId, reason, at: event.timestamp },
              },
            }));
            // `conversation.updated` follows and reads the conversation itself.
            return;
          }
          default:
            return;
        }
      },

      handleDelta(delta) {
        clearRetry(delta.messageId);
        placeIncoming(delta, false);
      },

      async resync() {
        const { activeId, detail } = get();
        await Promise.allSettled([
          get().loadConversations({ silent: true }),
          activeId !== null && detail.status !== 'not_found'
            ? loadDetail(activeId, detail.status === 'ready')
            : undefined,
        ]);
      },

      async handleBootChanged() {
        // The process that was streaming is gone: the server marks those replies interrupted.
        const state = get();
        const reads: Promise<void>[] = [];
        const { activeId } = state;
        if (activeId !== null) {
          for (const messageId of state.messageIds) {
            if (state.messages[messageId]?.status === 'streaming') {
              reads.push(readMessage(activeId, messageId, true));
            }
          }
        }
        for (const conversation of Object.values(state.conversations)) {
          if (conversation.activeMessageId !== null) reads.push(readConversation(conversation.id));
        }
        await Promise.allSettled(reads);
      },
    };
  });
}

export type ChatStoreApi = ReturnType<typeof createChatStore>;

/** The app's conversation store. */
export const useChat = createChatStore();

/* ---- Selectors ----
 * Each returns a primitive or an object the store keeps stable, so `useChat(selector)` only
 * re-renders when that value changes. A message row subscribes to its own id; the list
 * subscribes to `selectMessageIds`, which a streaming token does not touch.
 */

export const selectConversationIds = (state: ChatState) => state.list.ids;
export const selectConversation = (conversationId: string | null) => (state: ChatState) =>
  conversationId === null ? undefined : state.conversations[conversationId];
export const selectActiveConversation = (state: ChatState) =>
  state.activeId === null ? undefined : state.conversations[state.activeId];
export const selectMessageIds = (state: ChatState) => state.messageIds;
export const selectMessage = (messageId: string) => (state: ChatState) => state.messages[messageId];
/** The message's plain text; changes with every delta of this message only. */
export const selectMessageText = (messageId: string) => (state: ChatState) => {
  const message = state.messages[messageId];
  return message === undefined ? '' : messageText(message);
};
export const selectMessageStatus = (messageId: string) => (state: ChatState) =>
  state.messages[messageId]?.status;
export const selectPendingSend = (conversationId: string | null) => (state: ChatState) =>
  state.pending[pendingKey(conversationId)];
/**
 * True when the server could not resume the provider session for this reply and rebuilt the
 * context from the stored history (`Message.sessionMode`); the view shows a note above it.
 */
export const selectContextRebuilt = (messageId: string) => (state: ChatState) =>
  state.messages[messageId]?.sessionMode === 'reconstructed';
/** #653: the attempt the reply's provider is waiting for; undefined when it is not waiting. */
export const selectMessageRetry = (messageId: string) => (state: ChatState) =>
  state.retries[messageId];
/** The reply in progress of a conversation, or null. */
export const selectActiveMessageId = (conversationId: string | null) => (state: ChatState) =>
  conversationId === null ? null : (state.conversations[conversationId]?.activeMessageId ?? null);
/**
 * The reason of the handoff a reply ended with, from its stored `handoff` part (the last part
 * of the reply that asked for it). `undefined`: the reply has no such part to `toAgentId` (the
 * user changed the agent, or the part has not been read yet); null: handed over without a reason.
 */
export const selectHandoffReason =
  (messageId: string, toAgentId: string | null) =>
  (state: ChatState): string | null | undefined => {
    const parts = state.messages[messageId]?.parts;
    if (parts === undefined) return undefined;
    for (let index = parts.length - 1; index >= 0; index -= 1) {
      const part = parts[index]!;
      if (part.type === 'handoff') {
        return part.toAgentId === toAgentId ? part.reason : undefined;
      }
    }
    return undefined;
  };
/**
 * Ids of the drafts the loaded replies show as a `draft_ref` part, joined by `|` (one string,
 * so the list that subscribes to it is not re-rendered by a streaming token).
 */
export const selectReferencedDraftIds = (state: ChatState): string => {
  const ids = new Set<string>();
  for (const id of state.messageIds) {
    for (const part of state.messages[id]?.parts ?? []) {
      if (part.type === 'draft_ref') ids.add(part.draftId);
    }
  }
  return [...ids].join('|');
};
/** The last agent change of a conversation seen in this session (carries its reason). */
export const selectHandoff = (conversationId: string | null) => (state: ChatState) =>
  conversationId === null ? undefined : state.handoffs[conversationId];
/** The task selection running (or failed) in a conversation. */
export const selectSelection = (conversationId: string | null) => (state: ChatState) =>
  conversationId === null ? undefined : state.selections[conversationId];
/** The agent that produced a message; null for a plain reply and for user messages. */
export const selectMessageAgentId = (messageId: string) => (state: ChatState) =>
  state.messages[messageId]?.agentId ?? null;

/**
 * Where the agent that runs the open conversation changed: after which reply, and to whom.
 * Derived from stored facts only (each reply names its agent; the conversation names the
 * current one), so it reads the same after a reload. Encoded as one string
 * (`<messageId>><agentId>` joined by `|`, an empty agent meaning plain chat) so the list that
 * subscribes to it is not re-rendered by a streaming token.
 */
export const selectAgentChanges = (state: ChatState): string => {
  const active = state.activeId === null ? undefined : state.conversations[state.activeId];
  if (active === undefined) return '';
  const changes: string[] = [];
  let last: { id: string; agentId: string | null } | null = null;
  for (const id of state.messageIds) {
    const message = state.messages[id];
    if (message?.role !== 'assistant') continue;
    if (last !== null && last.agentId !== message.agentId) {
      changes.push(`${last.id}>${message.agentId ?? ''}`);
    }
    last = { id, agentId: message.agentId };
  }
  // A reply in progress is the current agent's; the change after the last finished reply is
  // the one that has not been answered yet.
  if (last !== null && last.agentId !== active.agentId && active.activeMessageId !== last.id) {
    changes.push(`${last.id}>${active.agentId ?? ''}`);
  }
  return changes.join('|');
};

export function parseAgentChanges(encoded: string): Map<string, string | null> {
  const changes = new Map<string, string | null>();
  if (encoded === '') return changes;
  for (const entry of encoded.split('|')) {
    const at = entry.indexOf('>');
    changes.set(entry.slice(0, at), entry.slice(at + 1) || null);
  }
  return changes;
}

/** Why the composer cannot send right now: `'busy'`, `'sending'` or null. */
export const selectSendBlock =
  (conversationId: string | null) =>
  (state: ChatState): Extract<ChatFailure, 'busy' | 'sending'> | null => {
    if (state.pending[pendingKey(conversationId)]?.status === 'sending') return 'sending';
    if (conversationId === null) return null;
    if (state.requesting[conversationId]) return 'sending';
    return state.conversations[conversationId]?.activeMessageId ? 'busy' : null;
  };

/* ---- Wiring ---- */

type ChatMonitor = Pick<
  ConnectionMonitor,
  'onEvent' | 'onDelta' | 'onSyncNeeded' | 'onBootChanged'
>;

/**
 * Connects a chat store to the connection monitor: events and deltas flow in, and the store
 * re-reads REST state when the monitor says it may be stale or the server process changed.
 * Nothing is sent from here: a pending send is only ever dispatched by a user action.
 */
export function startChat(monitor: ChatMonitor, store: ChatStoreApi = useChat): () => void {
  const stops = [
    monitor.onEvent((event) => store.getState().handleEvent(event)),
    monitor.onDelta((delta) => store.getState().handleDelta(delta)),
    monitor.onSyncNeeded(() => void store.getState().resync()),
    monitor.onBootChanged(() => void store.getState().handleBootChanged()),
  ];
  return () => {
    for (const stop of stops) stop();
  };
}
