import { randomUUID } from 'node:crypto';
import { DELTA_FLUSH_INTERVAL_MS, messageText } from '@studio/contracts';
import type {
  CancelResponse,
  Conversation,
  DelegatedUsage,
  Message,
  MessageError,
  MessagePart,
  MessageStatus,
  MessageUsage,
  ProviderKind,
  SendAccepted,
  ServerMessage,
} from '@studio/contracts';
import type {
  ConversationRecord,
  ConversationStore,
  MessageRecord,
} from '../db/conversations-store.ts';
import { ExternalToolWatch, hungToolMessage } from '../agents/tool-watch.ts';
import { AppError, ConflictError, NotFoundError, ValidationError } from '../errors.ts';
import type { EventBus } from '../events/bus.ts';
import type { Logger } from '../logger.ts';
import { redact } from '../providers/redact.ts';
import type { ProviderRegistry } from '../providers/registry.ts';
import type { AIProvider, RuntimeEvent, TurnHistoryItem, TurnInput } from '../providers/types.ts';
import { noteUsageLimit, withUsageLimit } from '../providers/usage-limit.ts';
import type { SeenUsageLimit } from '../providers/usage-limit.ts';
import type {
  AgentTurns,
  HandoffRequest,
  PreparedAgentRef,
  TurnAsker,
  RunHandle,
  ToolSink,
  TurnRequest,
} from '../agents/ports.ts';
import { PausableTimer } from '../agents/clock-holds.ts';
import type { ClockHolds } from '../agents/clock-holds.ts';

export interface EngineTimeouts {
  /** No first event from the provider within this time: the turn fails as a timeout. */
  firstEventMs: number;
  /**
   * Silence between two events. Not counted while a tool call is open: the provider is then
   * waiting for Studio (a delegated agent run can take minutes), not the other way round.
   */
  idleMs: number;
  /** Whole turn. */
  totalMs: number;
  /**
   * K-356: one call of an external MCP tool (`server:tool`: the browser, a device, a user's server).
   * Such a call has no limit of its own in Claude Code, so a browser whose window was closed
   * under a running call left the run hanging for good. `0` / `Infinity` turns the limit off.
   * Studio's own tools and Claude's built-in ones (a delegated agent, `Bash`) are not counted.
   */
  externalToolMs: number;
}

export const DEFAULT_TIMEOUTS: EngineTimeouts = {
  firstEventMs: 120_000,
  idleMs: 300_000,
  totalMs: 30 * 60_000,
  externalToolMs: 300_000,
};

const CHECKPOINT_INTERVAL_MS = 1000;
const CANCEL_WAIT_MS = 10_000;
/** How long a stopped provider gets to release its process before the turn is recorded. */
const PROVIDER_DRAIN_MS = 4000;
const TITLE_MAX = 60;

/** States in which a provider certainly cannot answer; anything else is tried for real. */
const BLOCKING_STATES = new Set([
  'not_installed',
  'authentication_required',
  'not_configured',
  'unsupported',
]);

export interface ConversationEngineOptions {
  store: ConversationStore;
  bus: EventBus;
  registry: ProviderRegistry;
  logger: Logger;
  /** Sends a transport message (stream delta) to every connected client. */
  broadcast: (message: ServerMessage) => void;
  timeouts?: Partial<EngineTimeouts>;
  /** The agent runtime. Without it every conversation is a plain chat. */
  agents?: AgentTurns;
  /**
   * C-03 (K-131): the turn's time limit stops while the test run its agent drives is paused or
   * waits for the user. Without it the limit is wall-clock time.
   */
  clocks?: ClockHolds;
}

interface ActiveTurn {
  conversationId: string;
  messageId: string;
  kind: ProviderKind;
  /** The answer so far. Plain chat: one text part. Agent turns add tool and reference parts. */
  parts: MessagePart[];
  /** Per part index: how much of a text part was already broadcast. */
  sent: number[];
  /** Parts changed since the last checkpoint. */
  dirty: boolean;
  controller: AbortController;
  stopReason: 'user' | 'timeout' | 'shutdown' | null;
  done: Promise<void>;
  /** Agent turn: the agent answering and its run record. */
  agentId: string | null;
  run: RunHandle | null;
  /** Asked for by `conversation.handoff`; applied when the answer completes. */
  handoff: HandoffRequest | null;
  /** The turn was recorded; late tool callbacks no longer change it. */
  closed: boolean;
  /** K-330b: a skill fast-path answer; its provider session is not the conversation's. */
  passThrough: boolean;
  /**
   * The answer was started by a handoff (`continueWith`), not by a user message. Such an answer
   * never continues into another agent by itself: one automatic continuation per user message.
   */
  auto: boolean;
}

interface StartRequest {
  clientRequestId: string;
  model?: string | undefined;
  /** The message answers this open agent question. */
  questionId?: string | undefined;
}

/** What `#launch` needs to turn the answer into an agent run. */
interface AgentTurnSpec {
  prepared: PreparedAgentRef;
  runId: string;
  /**
   * K-330b: the server's skill fast path: the executor answers with only this skill, on the
   * user's text alone (a fresh provider session, no history), as the same sentence in Claude.
   */
  passThrough?: { skill: string } | undefined;
}

/** A time limit as people read it: ms below a second, seconds below two minutes, else minutes. */
export function formatLimit(ms: number): string {
  if (ms < 1000) return `${ms} ms`;
  return ms < 120_000 ? `${Math.round(ms / 1000)} sn` : `${Math.round(ms / 60_000)} dk`;
}

function textLength(parts: MessagePart[]): number {
  let n = 0;
  for (const part of parts) if (part.type === 'text') n += part.text.length;
  return n;
}

/**
 * K-463: an address as people write it in a sentence. With a scheme always; without one only
 * when it cannot be anything else (`www.…`, or `localhost` / an IPv4 address with a port).
 * `example.com/x`, a file name, a version or a mail address is text and stays as it is.
 */
const TITLE_ADDRESS =
  /(?:(?<![\p{L}\p{N}_])https?:\/\/|(?<![\p{L}\p{N}_@./:-])www\.(?=[\p{L}\p{N}])|(?<![\p{L}\p{N}_@./:-])(?=(?:localhost|\d{1,3}(?:\.\d{1,3}){3}):\d{1,5}(?![\p{L}\p{N}_.])))[^\s<>"`]+/giu;

/** The host name of an address: no scheme, sign-in, port, path or query. Null when it has none. */
function addressHost(address: string): string | null {
  const rest = address.replace(/^https?:\/\//i, '').replace(/[/?#].*$/, '');
  const authority = rest.slice(rest.lastIndexOf('@') + 1);
  const host = authority.startsWith('[')
    ? (/^\[[^\]]*\]/.exec(authority)?.[0] ?? '')
    : authority.replace(/:.*$/, '');
  return /[\p{L}\p{N}]/u.test(host) ? host.toLowerCase() : null;
}

/**
 * K-463 (1): a title does not spend its 60 characters on an address. An address alone in
 * brackets goes with its brackets, a leading "ADDRESS adresindeki / adresinde / adresini" goes,
 * any other address is its host name. Nothing left: the first host is the title. A line without
 * an address is returned untouched.
 */
function withoutAddresses(line: string): string {
  const hosts: string[] = [];
  // Each address becomes "\n<index>\n" first: the line has no line break of its own.
  const marked = line.replace(TITLE_ADDRESS, (found: string) => {
    let address = found;
    // What follows the address in its sentence is not part of it: punctuation, a bracket that
    // was opened before it, a suffix after an apostrophe ("…com'u"). Counted once, not per step:
    // a message may be 20,000 brackets long.
    let unopened = found.split(')').length - found.split('(').length;
    while (address !== '') {
      const last = address.at(-1)!;
      if (last === ')' && unopened > 0) unopened -= 1;
      else if (!'.,;:!?'.includes(last)) break;
      address = address.slice(0, -1);
    }
    const suffix = /['’]\p{L}{1,8}$/u.exec(address);
    if (suffix !== null) address = address.slice(0, suffix.index);
    const host = addressHost(address);
    if (host === null) return found;
    hosts.push(host);
    return `\n${hosts.length - 1}\n${found.slice(address.length)}`;
  });
  if (hosts.length === 0) return line;
  const title = marked
    .replace(/ ?(?:\( ?\n\d+\n ?\)|< ?\n\d+\n ?>)/g, '')
    .replace(/^\n\d+\n adres(?:indeki|inde|ini)(?: |$)/i, '')
    .replace(/\n(\d+)\n/g, (_, index: string) => hosts[Number(index)]!)
    .trim();
  return /[\p{L}\p{N}]/u.test(title) ? title : hosts[0]!;
}

export function deriveTitle(text: string): string {
  const line = withoutAddresses(
    (text.split('\n').find((l) => l.trim() !== '') ?? '').replace(/\s+/g, ' ').trim(),
  );
  if (line.length <= TITLE_MAX) return line || 'Yeni sohbet';
  // Never cut between the two halves of a surrogate pair (emoji): the stored title would be malformed.
  const cut = line.slice(0, TITLE_MAX - 1).replace(/[\uD800-\uDBFF]$/, '');
  return `${cut.trimEnd()}…`;
}

/**
 * What the new agent is given when a handoff starts its answer without a user message. The
 * provider needs a prompt; the conversation records the instruction as a `system` message.
 */
export function handoffPrompt(instruction: string): string {
  return [
    '[Devir talimatı] Konuşma sana devredildi ve bu yanıtı kullanıcı yeni bir ileti yazmadan başlatıyorsun. Aşağıdaki metin kullanıcıdan DEĞİL, konuşmayı devreden ajandan gelir. Görünür konuşma geçmişini dayanak al; kullanıcının orada istemediği bir işi başlatma.',
    '',
    instruction,
  ].join('\n');
}

function toHistory(records: MessageRecord[]): TurnHistoryItem[] {
  const items: TurnHistoryItem[] = [];
  // A handoff instruction is the `system` message an answer replies to.
  const answered = new Set(
    records.flatMap(({ message }) =>
      message.role === 'assistant' && message.replyTo !== null ? [message.replyTo] : [],
    ),
  );
  for (const { message } of records) {
    const text = messageText(message);
    if (text.trim() === '') continue;
    if (message.role === 'user' || message.role === 'assistant')
      items.push({ role: message.role, text });
    else if (message.role === 'system' && answered.has(message.id))
      items.push({ role: 'user', text: handoffPrompt(text) });
  }
  return items;
}

/**
 * D-04 (K-145): the answer's usage with what its delegated runs used added in, and the split
 * in `delegated`. Own usage unchanged when nothing was delegated or the turn has no agent run.
 */
export function withDelegated(
  own: MessageUsage | null,
  run: Pick<RunHandle, 'delegatedUsage'> | null,
  onError: (err: unknown) => void = () => {},
): MessageUsage | null {
  if (own === null || run === null) return own;
  let delegated: DelegatedUsage | null;
  try {
    delegated = run.delegatedUsage();
  } catch (err) {
    onError(err);
    return own;
  }
  if (delegated === null) return own;
  const cacheRead =
    own.cacheReadTokens === undefined && delegated.cacheReadTokens === undefined
      ? undefined
      : (own.cacheReadTokens ?? 0) + (delegated.cacheReadTokens ?? 0);
  return {
    inputTokens: own.inputTokens + delegated.inputTokens,
    outputTokens: own.outputTokens + delegated.outputTokens,
    ...(cacheRead !== undefined ? { cacheReadTokens: cacheRead } : {}),
    delegated,
  };
}

/**
 * Owns every model call. One answer at a time per conversation; the user message and the
 * answer's lifecycle are persisted before and after the call, so a refresh, a reconnect or a
 * server restart always finds a truthful state.
 */
export class ConversationEngine {
  readonly #store: ConversationStore;
  readonly #bus: EventBus;
  readonly #registry: ProviderRegistry;
  readonly #logger: Logger;
  readonly #broadcast: (message: ServerMessage) => void;
  readonly #timeouts: EngineTimeouts;
  #agents: AgentTurns | undefined;
  readonly #supersedeListeners: Array<
    (conversationId: string, messageIds: readonly string[]) => void
  > = [];
  readonly #clocks: ClockHolds | undefined;
  readonly #active = new Map<string, ActiveTurn>();
  /** Conversations whose provider session was already continued in this process. */
  readonly #continued = new Set<string>();
  #ticker: NodeJS.Timeout | undefined;
  #lastCheckpoint = 0;
  #closing = false;

  constructor(options: ConversationEngineOptions) {
    this.#store = options.store;
    this.#bus = options.bus;
    this.#registry = options.registry;
    this.#logger = options.logger;
    this.#broadcast = options.broadcast;
    this.#timeouts = { ...DEFAULT_TIMEOUTS, ...options.timeouts };
    this.#agents = options.agents;
    this.#clocks = options.clocks;
  }

  get activeCount(): number {
    return this.#active.size;
  }

  /** Wires the agent runtime in once it exists (it is built after the engine). */
  useAgents(agents: AgentTurns): void {
    this.#agents = agents;
  }

  /**
   * K-180: called after an edit or a retry replaced messages (stored, before the new answer
   * starts), with the ids of the replaced messages. A throwing listener is logged and skipped.
   */
  onSuperseded(listener: (conversationId: string, messageIds: readonly string[]) => void): void {
    this.#supersedeListeners.push(listener);
  }

  /* ---- reads ---- */

  /** The stored message, with the text generated so far when its answer is still streaming. */
  live(record: MessageRecord): Message {
    const turn = this.#active.get(record.message.conversationId);
    if (!turn || turn.messageId !== record.message.id) return record.message;
    return { ...record.message, parts: turn.parts.map((part) => ({ ...part })) };
  }

  #requireConversation(id: string): ConversationRecord {
    const record = this.#store.getConversation(id);
    if (!record) throw new NotFoundError('Konuşma bulunamadı');
    return record;
  }

  #accepted(
    conversationId: string,
    userMessageId: string,
    assistantMessageId: string,
  ): SendAccepted {
    const conversation = this.#requireConversation(conversationId).conversation;
    const user = this.#store.getMessage(conversationId, userMessageId);
    const assistant = this.#store.getMessage(conversationId, assistantMessageId);
    if (!user || !assistant) throw new NotFoundError('İleti bulunamadı');
    return { conversation, userMessage: user.message, assistantMessage: this.live(assistant) };
  }

  /* ---- writes ---- */

  /** A repeated request returns the first result; it never starts a second model call. */
  #replay(clientRequestId: string, conversationId: string | null): SendAccepted | undefined {
    const known = this.#store.getClientRequest(clientRequestId);
    if (!known) return undefined;
    if (conversationId !== null && known.conversationId !== conversationId)
      throw new ConflictError('Bu istek kimliği başka bir konuşmada kullanılmış');
    return this.#accepted(known.conversationId, known.userMessageId, known.assistantMessageId);
  }

  async #usableProvider(kind: ProviderKind, model: string | null): Promise<AIProvider> {
    const provider = this.#registry.get(kind);
    if (!provider) throw new AppError('provider_unavailable', 503, 'Bu sağlayıcı kullanılamıyor');
    if (this.#closing) throw new AppError('provider_unavailable', 503, 'Sunucu kapanıyor');
    // A blocking state is looked at again first: the user may have signed in since.
    const status = await this.#registry.current(kind);
    if (BLOCKING_STATES.has(status.state))
      throw new AppError('provider_unavailable', 503, status.detail ?? 'Sağlayıcı bağlı değil');
    if (model !== null && status.models.length > 0 && !status.models.some((m) => m.id === model))
      throw new ValidationError([{ path: 'body.model', message: 'Sağlayıcı bu modeli sunmuyor' }]);
    return provider;
  }

  async create(
    request: StartRequest & {
      text: string;
      providerKind?: ProviderKind | undefined;
      /** undefined: the default agent when there is one to use. null: plain chat. */
      agentId?: string | null | undefined;
    },
    /**
     * K-359: runs in the transaction that creates the conversation, before its first turn can
     * start: what the first turn must already find (the conversation's own settings).
     */
    onCreated?: (conversationId: string) => void,
    /** K-391: who asks; a first turn that could not start for them is refused before it is stored. */
    asker?: TurnAsker,
  ): Promise<SendAccepted> {
    const replayed = this.#replay(request.clientRequestId, null);
    if (replayed) return replayed;
    const kind = request.providerKind ?? this.#registry.defaultKind;
    const model = request.model ?? null;
    const provider = await this.#usableProvider(kind, model);
    const agentId =
      request.agentId === undefined
        ? (this.#agents?.defaultAgentId(kind) ?? null)
        : request.agentId;
    const agent =
      agentId === null
        ? null
        : (this.#passThrough(agentId, kind, request.text) ?? this.#prepareAgent(agentId, kind));
    // K-391: a mobile test whose device is not there is refused here, with nothing written. (A
    // device that goes away between this and the start is still refused there, as before.)
    if (agent !== null && asker !== undefined) {
      const refused = this.#agents?.turnRefusal?.({
        ...asker,
        agent: agent.prepared,
        text: request.text,
      });
      if (refused) throw refused;
    }
    const now = new Date().toISOString();
    const conversationId = randomUUID();
    const title = deriveTitle(request.text);
    const ids = this.#store.transaction(() => {
      // Two identical requests can both pass the check above while the provider is checked.
      const again = this.#store.getClientRequest(request.clientRequestId);
      if (again) return { ...again, created: false };
      this.#store.insertConversation({
        id: conversationId,
        title,
        providerKind: kind,
        model,
        agentId,
        now,
      });
      onCreated?.(conversationId);
      return {
        ...this.#insertTurn(
          conversationId,
          request.text,
          request.clientRequestId,
          now,
          undefined,
          agent,
        ),
        created: true,
      };
    });
    if (!ids.created)
      return this.#accepted(ids.conversationId, ids.userMessageId, ids.assistantMessageId);
    this.#bus.publish({
      type: 'conversation.created',
      sessionId: conversationId,
      payload: { conversationId },
    });
    try {
      this.#announceTurn(conversationId, ids.userMessageId, ids.assistantMessageId, kind, []);
      this.#launch(
        provider,
        {
          conversationId,
          messageId: ids.assistantMessageId,
          kind,
          prompt: request.text,
          model: model ?? agent?.prepared.preferredModel ?? null,
          session: { id: null, resumeAt: null },
          history: [],
        },
        agent,
      );
    } catch (err) {
      // The turn is stored but could not be started: do not leave the conversation locked.
      this.#heal(conversationId);
      throw err;
    }
    return this.#accepted(conversationId, ids.userMessageId, ids.assistantMessageId);
  }

  /**
   * K-330b: a message that asks to run a named skill, on an orchestrator's turn in skill mode,
   * goes to the executor directly (the agent runtime decides; null when it does not apply).
   */
  #passThrough(agentId: string, kind: ProviderKind, text: string): AgentTurnSpec | null {
    try {
      const found = this.#agents?.skillPassThrough?.({ agentId, providerKind: kind, text });
      return found
        ? { prepared: found.agent, runId: randomUUID(), passThrough: { skill: found.skill } }
        : null;
    } catch (err) {
      this.#logger.warn({ err, agentId }, 'skill fast path could not be checked');
      return null;
    }
  }

  /** A checked agent plus the id its run will get, or a 4xx that says why it cannot run. */
  #prepareAgent(agentId: string, kind: ProviderKind): AgentTurnSpec {
    if (!this.#agents)
      throw new ValidationError([{ path: 'body.agentId', message: 'Ajan çalışma zamanı yok' }]);
    return { prepared: this.#agents.prepare(agentId, kind), runId: randomUUID() };
  }

  async send(
    conversationId: string,
    request: StartRequest & { text: string },
  ): Promise<SendAccepted> {
    return this.#turn(conversationId, request, (current) => ({
      prompt: request.text,
      newUserText: request.text,
      supersedeFrom: null,
      before: current,
      rewind: false,
    }));
  }

  /** Replaces the last answer with a new one to the same user message. */
  async retry(
    conversationId: string,
    messageId: string,
    request: StartRequest,
  ): Promise<SendAccepted> {
    return this.#turn(conversationId, request, (current) => {
      const target = current.find((r) => r.message.id === messageId);
      if (!target || target.message.role !== 'assistant')
        throw new NotFoundError('Asistan iletisi bulunamadı');
      if (current[current.length - 1] !== target)
        throw new ConflictError('Yalnız son yanıt yeniden denenebilir');
      const user = current.find((r) => r.message.id === target.message.replyTo);
      if (!user) throw new ConflictError('Bu yanıtın kullanıcı iletisi bulunamadı');
      // An answer a handoff started: the same instruction again, still not a user message.
      const instructed = user.message.role === 'system';
      return {
        prompt: instructed ? handoffPrompt(messageText(user.message)) : messageText(user.message),
        auto: instructed,
        newUserText: null,
        userMessageId: user.message.id,
        supersedeFrom: target.ordinal,
        before: current.filter((r) => r.ordinal < user.ordinal),
        rewind: true,
      };
    });
  }

  /** Replaces a user message (and everything after it) with new text and a new answer. */
  async edit(
    conversationId: string,
    messageId: string,
    request: StartRequest & { text: string },
  ): Promise<SendAccepted> {
    return this.#turn(conversationId, request, (current) => {
      const target = current.find((r) => r.message.id === messageId);
      if (!target || target.message.role !== 'user')
        throw new NotFoundError('Kullanıcı iletisi bulunamadı');
      return {
        prompt: request.text,
        newUserText: request.text,
        supersedeFrom: target.ordinal,
        before: current.filter((r) => r.ordinal < target.ordinal),
        rewind: true,
      };
    });
  }

  async #turn(
    conversationId: string,
    /** `text`: the message sent (send / edit); an agent question's answer is checked against it. */
    request: StartRequest & { text?: string },
    plan: (current: MessageRecord[]) => {
      prompt: string;
      /** The answer replies to a handoff instruction, not to a user message. */
      auto?: boolean;
      newUserText: string | null;
      userMessageId?: string;
      supersedeFrom: number | null;
      before: MessageRecord[];
      rewind: boolean;
    },
  ): Promise<SendAccepted> {
    const replayed = this.#replay(request.clientRequestId, conversationId);
    if (replayed) return replayed;
    this.#heal(conversationId);
    const first = this.#requireConversation(conversationId);
    if (first.conversation.activeMessageId !== null) throw this.#busy();
    const kind = first.conversation.providerKind;
    const model = request.model ?? first.conversation.model;
    const provider = await this.#usableProvider(kind, request.model ?? null);
    if (request.questionId !== undefined) {
      if (!this.#agents) throw new NotFoundError('Soru bulunamadı');
      this.#agents.checkQuestion(conversationId, request.questionId, request.text);
    }
    // Checked before anything is stored: an agent that cannot run refuses the message.
    const agent =
      first.conversation.agentId === null
        ? null
        : ((request.questionId === undefined && request.text !== undefined
            ? this.#passThrough(first.conversation.agentId, kind, request.text)
            : null) ?? this.#prepareAgent(first.conversation.agentId, kind));

    const now = new Date().toISOString();
    const result = this.#store.transaction(() => {
      const again = this.#store.getClientRequest(request.clientRequestId);
      if (again) return { replay: again } as const;
      const record = this.#requireConversation(conversationId);
      if (record.conversation.activeMessageId !== null) throw this.#busy();
      // The agent was switched while the provider was being checked: the caller tries again.
      if (record.conversation.agentId !== first.conversation.agentId)
        throw new ConflictError('Konuşmanın ajanı bu sırada değişti; yeniden gönderin');
      const p = plan(this.#store.listMessages(conversationId).items);
      const superseded =
        p.supersedeFrom === null
          ? []
          : this.#store.supersedeFrom(conversationId, p.supersedeFrom, now);
      const ids = this.#insertTurn(
        conversationId,
        p.newUserText,
        request.clientRequestId,
        now,
        p.userMessageId,
        agent,
      );
      const retitle =
        p.before.length === 0 &&
        p.newUserText !== null &&
        record.conversation.titleSource === 'auto';
      this.#store.updateConversation(conversationId, {
        ...(request.model !== undefined ? { model: request.model } : {}),
        ...(retitle ? { title: deriveTitle(p.newUserText!) } : {}),
      });

      // Where the provider's own session continues from. It is only trusted when its tip is
      // exactly what Studio shows before this turn: a completed answer the provider recorded in
      // the CURRENT session. After a stopped, failed or interrupted answer, or when that answer
      // belongs to an earlier session, the context is rebuilt from our own history instead, so
      // the model never sees messages the user no longer does.
      const anchor = p.before[p.before.length - 1];
      let session: TurnInput['session'] = { id: null, resumeAt: null };
      if (
        record.providerSessionId !== null &&
        anchor?.message.role === 'assistant' &&
        anchor.message.status === 'completed' &&
        anchor.providerMessageId !== null
      )
        session = { id: record.providerSessionId, resumeAt: anchor.providerMessageId };
      else if (record.providerSessionId !== null)
        // Dropped now, not when the turn ends: a turn that fails early must not leave it behind.
        this.#store.updateConversation(conversationId, { providerSessionId: null });
      return {
        ids,
        superseded,
        retitled: retitle || request.model !== undefined,
        createdUser: p.newUserText !== null,
        input: {
          prompt: p.prompt,
          auto: p.auto ?? false,
          session,
          history: toHistory(p.before),
        },
      };
    });
    if (result.replay !== undefined)
      return this.#accepted(
        result.replay.conversationId,
        result.replay.userMessageId,
        result.replay.assistantMessageId,
      );

    if (result.retitled)
      this.#bus.publish({
        type: 'conversation.updated',
        sessionId: conversationId,
        payload: { conversationId },
      });
    try {
      this.#announceTurn(
        conversationId,
        result.createdUser ? result.ids.userMessageId : null,
        result.ids.assistantMessageId,
        kind,
        result.superseded,
        result.ids.userMessageId,
      );
      // D-06 (K-144): before the new answer starts, so its `run.start` never joins a run that
      // waited for a question of a message the user replaced.
      if (result.superseded.length > 0) this.#closeSuperseded(conversationId, result.superseded);
      if (request.questionId !== undefined && result.createdUser)
        this.#agents?.answerQuestion(request.questionId, result.ids.userMessageId, request.text);
      this.#launch(
        provider,
        {
          conversationId,
          messageId: result.ids.assistantMessageId,
          kind,
          model: model ?? agent?.prepared.preferredModel ?? null,
          ...result.input,
        },
        agent,
      );
    } catch (err) {
      // The turn is stored but could not be started: do not leave the conversation locked.
      this.#heal(conversationId);
      throw err;
    }
    return this.#accepted(conversationId, result.ids.userMessageId, result.ids.assistantMessageId);
  }

  /** E-04: the message an answer replies to, as stored; null when there is none. */
  turnRequest(conversationId: string, assistantMessageId: string): TurnRequest | null {
    const answer = this.#store.getMessage(conversationId, assistantMessageId)?.message;
    if (!answer || answer.replyTo === null) return null;
    const request = this.#store.getMessage(conversationId, answer.replyTo)?.message;
    if (!request || request.supersededAt !== null) return null;
    return {
      messageId: request.id,
      role: request.role,
      text: messageText(request),
      createdAt: request.createdAt,
    };
  }

  /** E-04: the text of a stored, not superseded user message; null otherwise. */
  userText(conversationId: string, messageId: string): string | null {
    const message = this.#store.getMessage(conversationId, messageId)?.message;
    if (!message || message.role !== 'user' || message.supersededAt !== null) return null;
    return messageText(message);
  }

  #closeSuperseded(conversationId: string, messageIds: string[]): void {
    try {
      this.#agents?.supersede(conversationId, messageIds);
    } catch (err) {
      this.#logger.warn({ err, conversationId }, 'questions of superseded messages stayed open');
    }
    for (const listener of this.#supersedeListeners)
      try {
        listener(conversationId, messageIds);
      } catch (err) {
        this.#logger.warn({ err, conversationId }, 'a superseded-message listener failed');
      }
  }

  #busy(): AppError {
    return new AppError('conversation_busy', 409, 'Bu konuşmada süren bir yanıt var');
  }

  /** Inside a transaction: the user message (unless reused), the streaming answer, the lock. */
  #insertTurn(
    conversationId: string,
    userText: string | null,
    clientRequestId: string,
    now: string,
    existingUserMessageId?: string,
    agent: AgentTurnSpec | null = null,
    /** `system`: the text is a handoff instruction, not something the user wrote. */
    role: 'user' | 'system' = 'user',
  ): { conversationId: string; userMessageId: string; assistantMessageId: string } {
    const userMessageId = existingUserMessageId ?? randomUUID();
    if (userText !== null) {
      this.#store.insertMessage({
        id: userMessageId,
        conversationId,
        role,
        status: 'completed',
        parts: [{ type: 'text', text: userText }],
        replyTo: null,
        createdAt: now,
        completedAt: now,
      });
    }
    const assistantMessageId = randomUUID();
    this.#store.insertMessage({
      id: assistantMessageId,
      conversationId,
      role: 'assistant',
      status: 'streaming',
      parts: [{ type: 'text', text: '' }],
      replyTo: userMessageId,
      createdAt: now,
      completedAt: null,
      ...(agent ? { agentId: agent.prepared.agentId, agentRunId: agent.runId } : {}),
    });
    this.#store.updateConversation(conversationId, {
      activeMessageId: assistantMessageId,
      updatedAt: now,
    });
    const record = { conversationId, userMessageId, assistantMessageId };
    this.#store.insertClientRequest(clientRequestId, record, now);
    return record;
  }

  #announceTurn(
    conversationId: string,
    newUserMessageId: string | null,
    assistantMessageId: string,
    kind: ProviderKind,
    superseded: string[],
    replyTo: string | null = newUserMessageId,
    role: 'user' | 'system' = 'user',
  ): void {
    if (superseded.length > 0)
      this.#bus.publish({
        type: 'message.superseded',
        sessionId: conversationId,
        payload: { conversationId, messageIds: superseded },
      });
    if (newUserMessageId !== null)
      this.#bus.publish({
        type: 'message.created',
        sessionId: conversationId,
        payload: { conversationId, messageId: newUserMessageId, role },
      });
    // The answer's agent and agent run, so a view model can file the answer under them.
    const answer = this.#store.getMessage(conversationId, assistantMessageId)?.message;
    this.#bus.publish({
      type: 'message.started',
      sessionId: conversationId,
      payload: {
        conversationId,
        messageId: assistantMessageId,
        agentId: answer?.agentId ?? null,
        agentRunId: answer?.agentRunId ?? null,
        replyTo,
        providerKind: kind,
      },
    });
  }

  #launch(
    provider: AIProvider,
    spec: Pick<TurnInput, 'conversationId' | 'prompt' | 'model' | 'session' | 'history'> & {
      messageId: string;
      kind: ProviderKind;
      auto?: boolean;
    },
    agent: AgentTurnSpec | null = null,
  ): void {
    const controller = new AbortController();
    const passThrough = agent?.passThrough !== undefined;
    const turn: ActiveTurn = {
      conversationId: spec.conversationId,
      messageId: spec.messageId,
      kind: spec.kind,
      parts: [{ type: 'text', text: '' }],
      sent: [],
      dirty: false,
      controller,
      stopReason: null,
      done: Promise.resolve(),
      agentId: agent?.prepared.agentId ?? null,
      run: null,
      handoff: null,
      closed: false,
      auto: spec.auto ?? false,
      passThrough,
    };
    if (agent && this.#agents)
      turn.run = this.#agents.begin({
        agent: agent.prepared,
        runId: agent.runId,
        conversationId: spec.conversationId,
        messageId: spec.messageId,
        parentRunId: null,
        input: spec.prompt,
        model: spec.model,
        sink: this.#sink(turn),
        signal: controller.signal,
        ...(agent.passThrough !== undefined ? { skillsOverride: [agent.passThrough.skill] } : {}),
      });
    this.#active.set(spec.conversationId, turn);
    this.#ticker ??= setInterval(() => this.#tick(), DELTA_FLUSH_INTERVAL_MS);
    turn.done = this.#run(provider, turn, {
      conversationId: spec.conversationId,
      prompt: spec.prompt,
      model: spec.model,
      // K-330b: the user's text alone, in a session of its own (as in Claude).
      session: passThrough ? { id: null, resumeAt: null } : spec.session,
      history: passThrough ? [] : spec.history,
      ...(turn.run ? { profile: turn.run.profile } : {}),
      ephemeral: false,
      signal: controller.signal,
    }).catch((err) =>
      this.#logger.error({ err, conversationId: spec.conversationId }, 'turn crashed'),
    );
  }

  /** What tools may do to the answer being written. */
  #sink(turn: ActiveTurn): ToolSink {
    return {
      addPart: (part) => {
        if (turn.closed) return;
        // Text generated before the tool ran reaches the clients before the part exists.
        this.#flushSafely(turn);
        const known =
          part.type === 'draft_ref'
            ? turn.parts.findIndex((p) => p.type === 'draft_ref' && p.draftId === part.draftId)
            : -1;
        if (known >= 0) turn.parts[known] = part;
        else turn.parts.push(part);
        turn.dirty = true;
      },
      requestHandoff: (request) => {
        if (turn.closed) return { continues: false };
        // An answer a handoff started hands over like any other, but never starts the next one.
        const continues = request.continueWith !== undefined && !turn.auto;
        turn.handoff = continues ? request : { agentId: request.agentId, reason: request.reason };
        return { continues };
      },
    };
  }

  /** Text goes to the last part when that is text, else it opens a new text part. */
  #appendText(turn: ActiveTurn, text: string): void {
    const last = turn.parts[turn.parts.length - 1];
    if (last?.type === 'text') last.text += text;
    else turn.parts.push({ type: 'text', text });
    turn.dirty = true;
  }

  /** A tool call's lifecycle as a `tool_activity` part, keyed by `toolUseId`. */
  #toolPart(turn: ActiveTurn, event: Extract<RuntimeEvent, { type: 'tool' }>): void {
    this.#flushSafely(turn);
    const status =
      event.phase === 'started'
        ? 'running'
        : event.phase === 'completed'
          ? 'succeeded'
          : event.phase;
    const part = turn.parts.find(
      (p) => p.type === 'tool_activity' && p.toolUseId === event.toolUseId,
    );
    if (part?.type === 'tool_activity') part.status = status;
    else
      turn.parts.push({
        type: 'tool_activity',
        toolUseId: event.toolUseId,
        tool: event.tool,
        summary: event.summary,
        status,
      });
    turn.dirty = true;
  }

  #flush(turn: ActiveTurn): void {
    for (let index = 0; index < turn.parts.length; index += 1) {
      const part = turn.parts[index]!;
      if (part.type !== 'text') continue;
      const sent = turn.sent[index] ?? 0;
      if (part.text.length === sent) continue;
      this.#broadcast({
        kind: 'delta',
        conversationId: turn.conversationId,
        messageId: turn.messageId,
        partIndex: index,
        offset: sent,
        text: part.text.slice(sent),
      });
      turn.sent[index] = part.text.length;
    }
  }

  /** A broken socket must never take a turn (or the timer) down with it. */
  #flushSafely(turn: ActiveTurn): void {
    try {
      this.#flush(turn);
    } catch (err) {
      this.#logger.warn({ err }, 'delta broadcast failed');
    }
  }

  #tick(): void {
    const checkpoint = Date.now() - this.#lastCheckpoint >= CHECKPOINT_INTERVAL_MS;
    if (checkpoint) this.#lastCheckpoint = Date.now();
    for (const turn of this.#active.values()) {
      this.#flushSafely(turn);
      if (checkpoint && turn.dirty) {
        try {
          this.#store.saveParts(turn.messageId, turn.parts);
          turn.dirty = false;
        } catch (err) {
          this.#logger.warn({ err }, 'stream checkpoint failed');
        }
      }
    }
  }

  async #run(provider: AIProvider, turn: ActiveTurn, input: TurnInput): Promise<void> {
    const { signal } = turn.controller;
    let model: string | null = null;
    let sessionId: string | null = null;
    let providerMessageId: string | null = null;
    let sessionMode: Message['sessionMode'] = null;
    let done: { stopReason: string | null; usage: MessageUsage | null } | null = null;
    let failure: MessageError | null = null;
    let usageLimit: SeenUsageLimit | null = null;

    const stop = (reason: NonNullable<ActiveTurn['stopReason']>): void => {
      turn.stopReason ??= reason;
      turn.controller.abort(turn.stopReason);
    };
    const silent = (): void => {
      expired ??= 'silence';
      stop('timeout');
    };
    // K-394: the first-event limit starts when the provider is asked, not while Studio gathers
    // the run's context (a knowledge recall may take two minutes of its own, bounded there).
    let watchdog: NodeJS.Timeout | undefined;
    let gathering = false;
    /** Tool calls that started and have not reported their end. */
    const openTools = new Set<string>();
    /** Which limit ended the turn: the provider's silence, the turn's or the agent's own. */
    let expired: 'silence' | 'turn' | 'agent' | 'tool' | null = null;
    /** K-356: an external MCP call that never returns ends the turn. */
    let hungTool: string | null = null;
    const toolWatch = new ExternalToolWatch(this.#timeouts.externalToolMs, (tool) => {
      expired ??= 'tool';
      hungTool ??= tool;
      stop('timeout');
    });
    const agentLimit = turn.run?.maxDurationMs ?? Infinity;
    const limitMs = Math.min(this.#timeouts.totalMs, agentLimit);
    const clockKey = turn.run?.runId;
    // C-03: paused or waiting time of the driven test run does not count (K-131).
    const total = new PausableTimer(
      limitMs,
      () => {
        expired ??= agentLimit <= this.#timeouts.totalMs ? 'agent' : 'turn';
        stop('timeout');
      },
      clockKey !== undefined && (this.#clocks?.isHeld(clockKey) ?? false),
    );
    const unwatch =
      clockKey !== undefined
        ? this.#clocks?.watch(clockKey, (held) => total.follow(held || gathering))
        : undefined;
    const aborted = new Promise<'aborted'>((resolve) =>
      signal.addEventListener('abort', () => resolve('aborted'), { once: true }),
    );

    let iterator: AsyncIterator<RuntimeEvent> | undefined;
    try {
      // K-161: registered context contributors, inside the turn's cancellation. Without a
      // contributor nothing is awaited. Neither the first-event watchdog nor the turn's total
      // limit runs meanwhile (the step has its own).
      gathering = turn.run?.contextualize !== undefined;
      if (gathering) total.follow(true);
      let turnInput: TurnInput;
      try {
        turnInput = turn.run?.contextualize
          ? { ...input, profile: await turn.run.contextualize(signal) }
          : input;
      } finally {
        if (gathering) {
          gathering = false;
          total.follow(clockKey !== undefined && (this.#clocks?.isHeld(clockKey) ?? false));
        }
      }
      if (!signal.aborted) watchdog = setTimeout(silent, this.#timeouts.firstEventMs);
      // Inside the try: a provider that throws while starting must still end the turn (and
      // unlock the conversation) like any other failure.
      iterator = provider.stream(turnInput)[Symbol.asyncIterator]();
      while (!signal.aborted) {
        const next = await Promise.race([iterator.next(), aborted]);
        if (next === 'aborted' || next.done) break;
        const event: RuntimeEvent = next.value;
        if (event.type === 'tool') {
          if (event.phase === 'started') openTools.add(event.toolUseId);
          else openTools.delete(event.toolUseId);
          toolWatch.note(event);
        }
        // While a tool runs the silence is ours; only the turn's total limit applies then.
        clearTimeout(watchdog);
        watchdog = openTools.size === 0 ? setTimeout(silent, this.#timeouts.idleMs) : undefined;
        if (event.type === 'text') this.#appendText(turn, event.text);
        else if (event.type === 'tool') this.#toolPart(turn, event);
        else if (event.type === 'model') model = event.model;
        else if (event.type === 'checkpoint') providerMessageId = event.providerMessageId;
        else if (event.type === 'session') {
          sessionId = event.sessionId;
          sessionMode = event.mode;
          const first = !this.#continued.has(turn.conversationId);
          this.#continued.add(turn.conversationId);
          if (event.mode === 'reconstructed' || (event.mode === 'native' && first))
            this.#bus.publish({
              type: 'session.resumed',
              sessionId: turn.conversationId,
              payload: { conversationId: turn.conversationId, mode: event.mode },
            });
        } else if (event.type === 'rate_limit') {
          usageLimit = noteUsageLimit(usageLimit, event);
          this.#registry.noteRateLimit(turn.kind, {
            status: event.status,
            type: event.limitType,
            resetsAt: event.resetsAt,
          });
        } else if (event.type === 'retrying') this.#announceRetry(turn, event);
        else if (event.type === 'done') done = { stopReason: event.stopReason, usage: event.usage };
        // #653: a refusal for the usage limit names it, with the reset time when known.
        else if (event.type === 'error')
          failure = withUsageLimit(event.error, usageLimit, this.#registry.status(turn.kind));
        // After the engine's own bookkeeping: the run record publishes the tool events.
        if (turn.run) this.#recordSafely(turn, event);
        if (done || failure) break;
      }
    } catch (err) {
      // Not the raw error: a provider's message (and stack) can carry credentials.
      this.#logger.error(
        {
          conversationId: turn.conversationId,
          errorName: err instanceof Error ? err.name : typeof err,
          reason: redact(err instanceof Error ? err.message : String(err), 500),
        },
        'provider stream threw',
      );
      failure = {
        code: 'internal',
        message: 'Sağlayıcı beklenmedik bir hata verdi.',
        retryable: true,
      };
    } finally {
      clearTimeout(watchdog);
      toolWatch.clear();
      total.clear();
      unwatch?.();
    }
    // The provider releases its process/connection BEFORE the conversation is unlocked, so a
    // retry right after a stop never runs next to the call it replaces. Bounded: a provider
    // that does not let go is not waited on forever.
    if (iterator?.return) {
      const released = iterator.return().then(
        () => true,
        () => true,
      );
      const waited = await Promise.race([
        released,
        new Promise<false>((resolve) =>
          setTimeout(() => resolve(false), PROVIDER_DRAIN_MS).unref(),
        ),
      ]);
      if (!waited)
        this.#logger.warn(
          { conversationId: turn.conversationId },
          'provider did not release in time',
        );
    }

    let status: MessageStatus;
    if (done) status = 'completed';
    else if (turn.stopReason === 'user') status = 'cancelled';
    else if (turn.stopReason === 'shutdown') status = 'interrupted';
    else {
      status = 'failed';
      if (turn.stopReason === 'timeout')
        failure = {
          code: 'timeout',
          // The reason names the limit that was really reached (C-03).
          message:
            expired === 'agent'
              ? `Ajan süre sınırını aştı (${formatLimit(limitMs)}).`
              : expired === 'turn'
                ? `Yanıt süre sınırını aştı (${formatLimit(limitMs)}).`
                : expired === 'tool'
                  ? hungToolMessage(hungTool, formatLimit(toolWatch.limitMs))
                  : 'Sağlayıcı zamanında yanıt vermedi.',
          retryable: true,
        };
      failure ??= {
        code: 'provider_unavailable',
        message: 'Yanıt tamamlanmadan akış kesildi.',
        retryable: true,
      };
    }

    this.#flushSafely(turn);
    turn.closed = true;
    // A call that never reported its end did not succeed.
    for (const part of turn.parts)
      if (part.type === 'tool_activity' && part.status === 'running') part.status = 'failed';
    // Only a completed answer hands the conversation over.
    const handoff = status === 'completed' ? turn.handoff : null;
    // The reason stays with the answer that asked for it: the live event is gone after a reload.
    if (handoff)
      turn.parts.push({
        type: 'handoff',
        fromAgentId: turn.agentId,
        toAgentId: handoff.agentId,
        reason: handoff.reason === '' ? null : handoff.reason,
      });
    const parts: MessagePart[] = turn.parts;
    const now = new Date().toISOString();
    const ref = {
      conversationId: turn.conversationId,
      messageId: turn.messageId,
      agentId: turn.agentId,
      agentRunId: turn.run?.runId ?? null,
    };
    let recorded = false;
    // D-04 (K-145): the answer's usage is its own turn plus what the runs it delegated used;
    // the agent run keeps its own turn only (the delegated runs have records of their own).
    const ownUsage = done?.usage ?? null;
    const usage = withDelegated(ownUsage, status === 'completed' ? turn.run : null, (err) =>
      this.#logger.warn({ err, messageId: turn.messageId }, 'delegated usage unavailable'),
    );
    const endRun = (): void => {
      if (!turn.run) return;
      try {
        turn.run.finish(
          status === 'completed'
            ? { status, usage: ownUsage }
            : status === 'failed'
              ? { status, error: failure! }
              : status === 'cancelled'
                ? { status }
                : { status: 'interrupted' },
        );
      } catch (err) {
        this.#logger.error({ err, ...ref }, 'could not record the end of an agent run');
      }
    };
    try {
      this.#store.transaction(() => {
        // A different provider session: the rewind points of the old one are gone with it.
        const known = this.#store.getConversation(turn.conversationId)?.providerSessionId ?? null;
        if (handoff || turn.passThrough || (sessionId !== null && sessionId !== known))
          this.#store.clearProviderMessageIds(turn.conversationId);
        this.#store.finishMessage(turn.messageId, {
          status,
          parts,
          model,
          error: status === 'failed' ? failure : null,
          stopReason: done?.stopReason ?? null,
          usage,
          providerMessageId:
            status === 'completed' && !handoff && !turn.passThrough ? providerMessageId : null,
          sessionMode,
          completedAt: now,
        });
        this.#store.updateConversation(turn.conversationId, {
          activeMessageId: null,
          updatedAt: now,
          // The session belongs to the agent that just answered; the next one starts its own.
          ...(handoff
            ? { agentId: handoff.agentId, providerSessionId: null }
            : turn.passThrough
              ? { providerSessionId: null }
              : sessionId !== null
                ? { providerSessionId: sessionId }
                : {}),
        });
      });
      this.#active.delete(turn.conversationId);
      endRun();
      if (status === 'completed')
        this.#bus.publish({
          type: 'message.completed',
          sessionId: turn.conversationId,
          payload: { ...ref, stopReason: done!.stopReason, usage },
        });
      else if (status === 'failed')
        this.#bus.publish({
          type: 'message.failed',
          sessionId: turn.conversationId,
          payload: { ...ref, error: failure! },
        });
      else
        this.#bus.publish({
          type: 'message.cancelled',
          sessionId: turn.conversationId,
          payload: { ...ref, reason: status === 'cancelled' ? 'user' : 'shutdown' },
        });
      if (handoff) {
        this.#continued.delete(turn.conversationId);
        this.#announceAgentChange(
          turn.conversationId,
          turn.agentId,
          handoff.agentId,
          handoff.reason,
        );
        if (sessionId !== null) this.#forgetSession(provider, sessionId);
      }
      recorded = true;
    } catch (err) {
      this.#logger.error({ err, ...ref }, 'could not record the end of a turn');
      endRun();
    } finally {
      this.#active.delete(turn.conversationId);
      if (this.#active.size === 0 && this.#ticker) {
        clearInterval(this.#ticker);
        this.#ticker = undefined;
      }
    }
    if (status === 'completed') this.#registry.noteSuccess(turn.kind);
    else if (status === 'failed' && failure) this.#registry.noteFailure(turn.kind, failure);
    this.#logger.info(
      {
        ...ref,
        provider: turn.kind,
        status,
        model,
        chars: textLength(turn.parts),
        error: failure?.code,
        ...(turn.agentId !== null ? { agent: turn.agentId } : {}),
      },
      'turn finished',
    );
    // Last, and in the same tick as the unlock above: no user message can slip in between.
    if (recorded && handoff?.continueWith !== undefined)
      this.#continueAfterHandoff(provider, turn, handoff.agentId, handoff.continueWith);
  }

  /**
   * Starts the new agent's answer right after a handoff that carried a task (`continueWith`).
   * The task is stored as a `system` message (the user did not write it) and the answer replies
   * to it. Nothing starts when the handing-off answer was stopped, asked the user a question,
   * was itself started by a handoff, or when the conversation changed in the meantime; then the
   * new agent simply answers the user's next message. Never throws.
   */
  #continueAfterHandoff(
    provider: AIProvider,
    turn: ActiveTurn,
    agentId: string,
    instruction: string,
  ): void {
    const conversationId = turn.conversationId;
    const skip = (reason: string): void =>
      this.#logger.info({ conversationId, agent: agentId, reason }, 'handoff does not continue');
    if (turn.auto) return skip('one automatic continuation per user message');
    if (this.#closing) return skip('server is closing');
    // A stop that arrived while the answer was completing still means "do not go on".
    if (turn.stopReason !== null) return skip('the answer was stopped');
    if (turn.parts.some((part) => part.type === 'question'))
      return skip('an open question waits for the user');
    let started = false;
    try {
      const record = this.#store.getConversation(conversationId);
      if (
        !record ||
        record.conversation.archivedAt !== null ||
        record.conversation.activeMessageId !== null ||
        record.conversation.agentId !== agentId
      )
        return skip('the conversation changed');
      const agent = this.#prepareAgent(agentId, turn.kind);
      const now = new Date().toISOString();
      const { ids, history } = this.#store.transaction(() => ({
        history: toHistory(this.#store.listMessages(conversationId).items),
        ids: this.#insertTurn(
          conversationId,
          instruction,
          `handoff-${turn.messageId}`,
          now,
          undefined,
          agent,
          'system',
        ),
      }));
      started = true;
      this.#announceTurn(
        conversationId,
        ids.userMessageId,
        ids.assistantMessageId,
        turn.kind,
        [],
        ids.userMessageId,
        'system',
      );
      this.#launch(
        provider,
        {
          conversationId,
          messageId: ids.assistantMessageId,
          kind: turn.kind,
          prompt: handoffPrompt(instruction),
          model: record.conversation.model ?? agent.prepared.preferredModel ?? null,
          // The handoff dropped the provider session: the new agent starts from what is visible.
          session: { id: null, resumeAt: null },
          history,
          auto: true,
        },
        agent,
      );
    } catch (err) {
      this.#logger.warn(
        { conversationId, agent: agentId, reason: err instanceof Error ? err.name : typeof err },
        'could not continue after a handoff',
      );
      // The turn is stored but could not be started: do not leave the conversation locked.
      if (started) this.#heal(conversationId);
    }
  }

  #recordSafely(turn: ActiveTurn, event: RuntimeEvent): void {
    try {
      turn.run?.record(event);
    } catch (err) {
      this.#logger.warn({ err, conversationId: turn.conversationId }, 'run record failed');
    }
  }

  /**
   * #653: the provider waits before trying a throttled call again; the person sees that on the
   * answer in progress. The event reached the loop, so the silence watchdog already counted it.
   */
  #announceRetry(turn: ActiveTurn, event: Extract<RuntimeEvent, { type: 'retrying' }>): void {
    const whole = (n: number, least: number): number =>
      Number.isFinite(n) ? Math.max(least, Math.round(n)) : least;
    try {
      this.#bus.publish({
        type: 'message.retrying',
        sessionId: turn.conversationId,
        payload: {
          conversationId: turn.conversationId,
          messageId: turn.messageId,
          agentId: turn.agentId,
          agentRunId: turn.run?.runId ?? null,
          attempt: whole(event.attempt, 1),
          maxAttempts: whole(event.maxAttempts, 1),
          delayMs: whole(event.delayMs, 0),
          status: event.status === null ? null : whole(event.status, 0),
        },
      });
    } catch (err) {
      this.#logger.warn({ err, conversationId: turn.conversationId }, 'retry notice failed');
    }
  }

  #announceAgentChange(
    conversationId: string,
    fromAgentId: string | null,
    toAgentId: string | null,
    reason: string | null,
  ): void {
    try {
      this.#bus.publish({
        type: 'conversation.handoff',
        sessionId: conversationId,
        payload: { conversationId, fromAgentId, toAgentId, reason },
      });
      this.#bus.publish({
        type: 'conversation.updated',
        sessionId: conversationId,
        payload: { conversationId },
      });
    } catch (err) {
      this.#logger.error({ err, conversationId }, 'could not announce an agent change');
    }
  }

  /** What the provider kept for a session nobody continues any more (best effort). */
  #forgetSession(provider: AIProvider | undefined, sessionId: string): void {
    provider
      ?.forget?.(sessionId)
      .catch((err: unknown) =>
        this.#logger.warn(
          { reason: err instanceof Error ? err.name : typeof err },
          'provider transcript could not be removed',
        ),
      );
  }

  /**
   * Gives the conversation to another agent (null: plain chat). Refused while an answer is
   * running. The provider session is dropped: the new agent starts from the visible history
   * and never sees the previous agent's internal context.
   */
  setAgent(conversationId: string, agentId: string | null): Conversation {
    this.#heal(conversationId);
    const record = this.#requireConversation(conversationId);
    if (record.conversation.activeMessageId !== null) throw this.#busy();
    const from = record.conversation.agentId;
    if (from === agentId) return record.conversation;
    if (agentId !== null) this.#prepareAgent(agentId, record.conversation.providerKind);
    this.#store.transaction(() => {
      const again = this.#requireConversation(conversationId);
      if (again.conversation.activeMessageId !== null) throw this.#busy();
      this.#store.clearProviderMessageIds(conversationId);
      this.#store.updateConversation(conversationId, { agentId, providerSessionId: null });
    });
    this.#continued.delete(conversationId);
    this.#announceAgentChange(conversationId, from, agentId, null);
    if (record.providerSessionId !== null)
      this.#forgetSession(
        this.#registry.get(record.conversation.providerKind),
        record.providerSessionId,
      );
    return this.#requireConversation(conversationId).conversation;
  }

  /** Stops the running answer. Idempotent. */
  async cancel(conversationId: string): Promise<CancelResponse> {
    this.#requireConversation(conversationId);
    const turn = this.#active.get(conversationId);
    if (!turn && this.#heal(conversationId))
      return {
        conversation: this.#requireConversation(conversationId).conversation,
        cancelled: true,
      };
    if (!turn)
      return {
        conversation: this.#requireConversation(conversationId).conversation,
        cancelled: false,
      };
    turn.stopReason ??= 'user';
    turn.controller.abort(turn.stopReason);
    await Promise.race([
      turn.done,
      new Promise((resolve) => setTimeout(resolve, CANCEL_WAIT_MS).unref()),
    ]);
    return {
      conversation: this.#requireConversation(conversationId).conversation,
      cancelled: true,
    };
  }

  /** Whether the conversation may be deleted right now. */
  async stopFor(conversationId: string): Promise<void> {
    if (this.#active.has(conversationId)) await this.cancel(conversationId);
    else this.#heal(conversationId);
  }

  /**
   * A conversation the database calls busy while no call is running here (a write failed at
   * the wrong moment) would stay locked until restart. Its answer is closed as interrupted.
   */
  #heal(conversationId: string): boolean {
    if (this.#active.has(conversationId)) return false;
    const messageId = this.#store.getConversation(conversationId)?.conversation.activeMessageId;
    if (!messageId) return false;
    this.#logger.warn({ conversationId, messageId }, 'closing an answer that no call is producing');
    this.#interrupt(conversationId, messageId);
    return true;
  }

  #interrupt(conversationId: string, messageId: string): void {
    const record = this.#store.getMessage(conversationId, messageId);
    const now = new Date().toISOString();
    this.#store.transaction(() => {
      if (record && record.message.status === 'streaming')
        this.#store.finishMessage(messageId, {
          status: 'interrupted',
          parts: record.message.parts,
          model: record.message.model,
          error: null,
          stopReason: null,
          usage: null,
          providerMessageId: null,
          sessionMode: record.message.sessionMode,
          completedAt: now,
        });
      this.#store.updateConversation(conversationId, { activeMessageId: null });
    });
    if (record?.message.agentRunId) this.#agents?.abandon(record.message.agentRunId);
    try {
      this.#bus.publish({
        type: 'message.cancelled',
        sessionId: conversationId,
        payload: {
          conversationId,
          messageId,
          agentId: record?.message.agentId ?? null,
          agentRunId: record?.message.agentRunId ?? null,
          reason: 'shutdown',
        },
      });
    } catch (err) {
      this.#logger.error({ err, conversationId }, 'could not announce an interrupted answer');
    }
  }

  /**
   * Startup: an answer that was still streaming when the previous process died can never
   * finish. It is marked `interrupted` (its text so far is kept) and the conversation unlocked.
   */
  recover(): number {
    const stale = this.#store.listBusy();
    for (const { conversationId, messageId } of stale) this.#interrupt(conversationId, messageId);
    return stale.length;
  }

  /** Shutdown: stop every running answer and wait (briefly) until each is recorded. */
  async shutdown(timeoutMs = 5000): Promise<void> {
    if (this.#closing) return;
    this.#closing = true;
    const turns = [...this.#active.values()];
    for (const turn of turns) {
      turn.stopReason ??= 'shutdown';
      turn.controller.abort(turn.stopReason);
    }
    await Promise.race([
      Promise.allSettled(turns.map((turn) => turn.done)),
      new Promise((resolve) => setTimeout(resolve, timeoutMs).unref()),
    ]);
    if (this.#ticker) clearInterval(this.#ticker);
    this.#ticker = undefined;
  }
}

export type { Conversation };
