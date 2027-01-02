/**
 * K-438 – K-440: Slack as a way into Studio. Somebody mentions the bot in a channel (or writes to
 * it directly); Studio starts the work AS THAT PERSON, in a conversation of their own, and says in
 * the same thread how it goes: one status message that is edited, the agent's questions, the
 * result with the report's address.
 *
 * - Who: the member's e-mail address (`users.info`) is a Studio user's identity. On a shared
 *   installation only somebody who signed in to Studio before (nobody is created here), and never
 *   an administrator: at most a Test mühendisi, as through the MCP server. Locally the machine is
 *   one person's: the address must be on the card's list, and the work is the machine's own.
 * - Whose: a thread is the conversation of whoever opened it. Nobody else writes into it, answers
 *   its questions or stops it from Slack. Nothing else of Studio is reachable from Slack.
 * - Once: an event is taken once (`event_id`, and the message's channel + `ts`); every message is claimed in `slack_posts` before it
 *   is sent, so a restart sends nothing twice. A claim whose send was cut off stays claimed: a
 *   message may be missing after a crash, never doubled.
 * - Slack being away stops nothing: every call here is in the background of Studio's own work,
 *   and a failure is one log line (a code, never a text or a token).
 */
import { createHash } from 'node:crypto';
import { isRunTerminal, MESSAGE_TEXT_MAX, messageText, SLACK_BOT_SCOPES } from '@studio/contracts';
import type {
  AgentQuestion,
  ExecutionEvent,
  RunReport,
  SlackConnectionState,
  SlackOverview,
  SlackProblem,
  SlackTestResponse,
  TestRun,
} from '@studio/contracts';
import type { StudioContext } from '../context.ts';
import { AppError } from '../errors.ts';
import { runAs } from '../identity/actor.ts';
import type { Actor } from '../identity/actor.ts';
import { ACCOUNT_MISSING_TEXT } from '../identity/claude-accounts.ts';
import type { ClaudeAccounts } from '../identity/claude-accounts.ts';
import type { Logger } from '../logger.ts';
import { problemOf, SlackError, SlackProblemError, textOf } from './client.ts';
import type { SlackClient, SlackSecrets } from './client.ts';
import {
  ACTION,
  ANSWER_VIEW,
  answerableInSlack,
  answerMessage,
  answerOfOption,
  answersOfView,
  answerView,
  closedQuestionMessage,
  HELP_TEXT,
  questionMessage,
  resultMessage,
  resultMissingMessage,
  SENTENCE,
  sharedNoticeMessage,
  statusMessage,
  taskText,
  verdictLabel,
  wholeMessage,
} from './format.ts';
import type { SlackAnswer, SlackMessage, StatusPhase } from './format.ts';
import { SlackSocket } from './socket.ts';
import type { SlackEnvelope, SlackSocketOptions } from './socket.ts';
import type { SlackStore, SlackThread } from './store.ts';

type Ctx = Pick<
  StudioContext,
  | 'config'
  | 'bus'
  | 'stores'
  | 'identity'
  | 'roles'
  | 'engine'
  | 'agents'
  | 'execution'
  | 'line'
  | 'reports'
>;

export interface SlackServiceOptions {
  ctx: Ctx;
  store: SlackStore;
  client: SlackClient;
  secrets: SlackSecrets;
  /** Shared installation: each person's own Claude account; null locally. */
  claudeAccounts: ClaudeAccounts | null;
  /** Studio's address as people open it; null when not known. */
  studioOrigin: () => string | null;
  testMode: boolean;
  logger: Logger;
  /** The status message is edited at most this often. Default 5 s. */
  statusIntervalMs?: number | undefined;
  /** An owed message is sent again after this, then after twice as long ... Default 60 s. */
  retryMs?: number | undefined;
  /**
   * A reading of who a channel is shared with is relied on this long, and only by the edits of a
   * status message that is already there. Default 1 min.
   */
  audienceTtlMs?: number | undefined;
  /** Tests: the socket's waits. */
  socket?: Partial<
    Pick<
      SlackSocketOptions,
      'minBackoffMs' | 'maxBackoffMs' | 'helloTimeoutMs' | 'pingMs' | 'retireMs' | 'steadyMs'
    >
  >;
}

/** Where to say something: a thread of a channel, or a direct message (nothing is threaded there). */
interface Place {
  channel: string;
  threadTs: string | undefined;
}

type Person = { actor: Actor | null } | { refusal: string };
/**
 * `foreign`: of another Slack workspace; `away`: Slack did not answer just now (nothing is known);
 * null: no address, a bot, a closed account, or Slack refuses to tell (a missing scope).
 */
type Member = { email: string } | 'foreign' | 'away' | null;

interface Live {
  lastSentAt: number;
  lastSent: string;
  timer: NodeJS.Timeout | null;
  /** How the newest answer ended: a short cut. Null: read from what is stored (`#endedAs`). */
  ended: 'stopped' | 'failed' | 'interrupted' | null;
  /**
   * K-440: messages Slack is known NOT to have taken (the rate limit outlasted the waiting), and
   * an edit of the status that did not arrive, by key. They are sent again later; a new message
   * whose end is unknown is never among them.
   */
  owed: Map<string, SlackMessage>;
  retry: NodeJS.Timeout | null;
  retries: number;
}

/**
 * K-438 (O3): who reads a channel. `internal`: this workspace, or workspaces of its own
 * organization. `shared`: another company too (Slack Connect), now or once an invitation is
 * accepted. The rest is "not known", which is treated as shared: `away` passes (Slack did not
 * answer), `no_scope` and `unreadable` last.
 */
type Audience = 'internal' | 'shared' | 'away' | 'no_scope' | 'unreadable';
const AUDIENCE_REFUSAL: Record<Exclude<Audience, 'internal'>, string> = {
  shared: SENTENCE.sharedChannel,
  away: SENTENCE.audienceAway,
  no_scope: SENTENCE.audienceNoScope,
  unreadable: SENTENCE.audienceUnreadable,
};
/** A failed reading is not asked again at every edit of the status. */
const AUDIENCE_FAILED_TTL_MS = 30_000;

const EMAIL_TTL_MS = 10 * 60_000;
/**
 * "yeni sohbet" at the start of a direct message. K-469: one pattern for the test and for taking
 * it out, and `İ` by name: the capital of Turkish `i` does not fold to it ("YENİ SOHBET").
 */
const FRESH = /^yen[iİ] sohbet(?![\p{L}\p{N}])[:,]?\s*/iu;
const RECONCILE_WINDOW_MS = 24 * 60 * 60_000;
/** An owed message is tried this often (60 s, 2 min ... about half an hour in all). */
const OWED_RETRIES_MAX = 5;
const str = (value: unknown, max = 300): string | null =>
  typeof value === 'string' && value !== '' && value.length <= max ? value : null;
const obj = (value: unknown): Record<string, unknown> =>
  typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {};

export class SlackService {
  readonly #ctx: Ctx;
  readonly #store: SlackStore;
  readonly #client: SlackClient;
  readonly #secrets: SlackSecrets;
  readonly #options: SlackServiceOptions;
  readonly #logger: Logger;
  readonly #pod: boolean;
  readonly #admins: ReadonlySet<string>;
  readonly #interval: number;
  readonly #retryMs: number;
  readonly #audienceTtl: number;

  #state: SlackConnectionState = 'off';
  #problem: SlackProblem | null = null;
  #workspace: {
    id: string;
    /** The Enterprise Grid the workspace is part of; null outside of one. */
    enterpriseId: string | null;
    name: string | null;
    botUserId: string;
  } | null = null;
  #socket: SlackSocket | null = null;
  #restarting: Promise<void> = Promise.resolve();
  #closed = false;
  #unsubscribe: (() => void) | null = null;

  /** Conversations that have a thread: the event path looks nothing else up. */
  readonly #tracked = new Set<string>();
  readonly #live = new Map<string, Live>();
  /** One thing at a time per conversation, so the thread reads in the order things happened. */
  readonly #queues = new Map<string, Promise<void>>();
  readonly #members = new Map<string, { member: Member; at: number }>();
  readonly #audiences = new Map<string, { audience: Audience; at: number }>();

  constructor(options: SlackServiceOptions) {
    this.#options = options;
    this.#ctx = options.ctx;
    this.#store = options.store;
    this.#client = options.client;
    this.#secrets = options.secrets;
    this.#logger = options.logger;
    this.#pod = options.ctx.config.deployment === 'pod';
    this.#admins = new Set(options.ctx.config.admins ?? []);
    this.#interval = options.statusIntervalMs ?? 5000;
    this.#retryMs = options.retryMs ?? 60_000;
    this.#audienceTtl = options.audienceTtlMs ?? 60_000;
    for (const id of this.#store.conversationIds()) this.#tracked.add(id);
    this.#unsubscribe = this.#ctx.bus.subscribe((event, delivery) => {
      if (!delivery.ephemeral) this.#onEvent(event);
    });
  }

  /* ------------------------------------------------------------ connection */

  /** After the server is ready: connects when both tokens are stored. Never throws. */
  start(): void {
    this.#store.pruneEvents();
    void this.restart().then(() => this.#reconcile());
  }

  /** Drops the connection and opens it again with what is stored now. */
  restart(): Promise<void> {
    this.#restarting = this.#restarting.then(() => this.#connect()).catch(() => undefined);
    return this.#restarting;
  }

  async stop(): Promise<void> {
    this.#closed = true;
    this.#unsubscribe?.();
    this.#unsubscribe = null;
    for (const live of this.#live.values()) {
      if (live.timer !== null) clearTimeout(live.timer);
      if (live.retry !== null) clearTimeout(live.retry);
    }
    await this.#restarting;
    await this.#socket?.stop();
    this.#socket = null;
    await Promise.race([
      Promise.all([...this.#queues.values()]),
      new Promise((resolve) => setTimeout(resolve, 1000).unref()),
    ]);
  }

  async #connect(): Promise<void> {
    await this.#socket?.stop();
    this.#socket = null;
    this.#workspace = null;
    this.#set('off', null);
    if (this.#closed || !this.#secrets.available) return;
    const [bot, app] = await Promise.all([
      this.#secrets.stored('bot').catch(() => false),
      this.#secrets.stored('app').catch(() => false),
    ]);
    if (!bot || !app) return;
    if (!this.#pod && (await this.#secrets.allowed()).length === 0)
      return this.#set('problem', 'allow_list_empty');
    this.#set('connecting', null);
    this.#socket = new SlackSocket({
      ...this.#options.socket,
      testMode: this.#options.testMode,
      logger: this.#logger,
      open: async (signal) => {
        // Who the bot is, once per connection attempt until known: its own messages and the
        // mention of it are recognised by this id.
        if (this.#workspace === null) await this.#identify(signal);
        const answer = await this.#client.call('apps.connections.open', 'app', {}, signal);
        const url = typeof answer.url === 'string' ? answer.url : '';
        if (url === '') throw new SlackError('unreachable', 'no_address');
        return url;
      },
      onState: ({ state, problem }) => this.#set(state, problem),
      onEnvelope: (envelope) => this.#onEnvelope(envelope),
    });
    this.#socket.start();
  }

  async #identify(signal?: AbortSignal): Promise<void> {
    try {
      const answer = await this.#client.call('auth.test', 'bot', {}, signal);
      const id = str(answer.team_id);
      const botUserId = str(answer.user_id);
      if (id === null || botUserId === null) throw new SlackError('unreachable', 'bad_answer');
      const enterpriseId = str(answer.enterprise_id);
      this.#workspace = { id, enterpriseId, name: textOf(answer.team, 200), botUserId };
    } catch (err) {
      throw new SlackProblemError(problemOf(err, 'bot'));
    }
  }

  #set(state: SlackConnectionState, problem: SlackProblem | null): void {
    if (state === this.#state && problem === this.#problem) return;
    this.#state = state;
    this.#problem = problem;
    this.#logger.info({ state, problem }, 'slack connection');
    if (state !== 'connected') return;
    // Slack is back: what is owed goes now, however often it was tried in vain.
    for (const [conversationId, live] of this.#live) {
      if (live.owed.size === 0) continue;
      live.retries = 0;
      this.#enqueue(conversationId, () => this.#payOwed(conversationId));
    }
  }

  async overview(): Promise<SlackOverview> {
    const [botTokenStored, appTokenStored] = await Promise.all([
      this.#secrets.stored('bot'),
      this.#secrets.stored('app'),
    ]);
    return {
      secureStoreAvailable: this.#secrets.available,
      botTokenStored,
      appTokenStored,
      state: this.#state,
      workspace: this.#workspace?.name ?? null,
      problem: this.#problem,
      allowedEmails: this.#pod ? null : await this.#secrets.allowed(),
    };
  }

  /** Asks Slack about the two stored tokens. Changes nothing of the running connection. */
  async test(signal?: AbortSignal): Promise<SlackTestResponse> {
    const failed = (problem: SlackProblem): SlackTestResponse => ({
      ok: false,
      workspace: null,
      botName: null,
      problem,
      missingScopes: null,
    });
    let auth: Record<string, unknown>;
    let scopes: string[] | null;
    try {
      ({ answer: auth, scopes } = await this.#client.ask('auth.test', 'bot', {}, signal));
    } catch (err) {
      return failed(problemOf(err, 'bot'));
    }
    try {
      // Only asks for an address; no socket is opened to it.
      await this.#client.call('apps.connections.open', 'app', {}, signal);
    } catch (err) {
      return failed(problemOf(err, 'app'));
    }
    // K-438 (O3): an app installed from an older manifest keeps its older scopes; without
    // `channels:read` nothing starts in a channel. Slack names the token's scopes with its answer.
    const missingScopes =
      scopes === null ? null : SLACK_BOT_SCOPES.filter((scope) => !scopes.includes(scope));
    const lacking = missingScopes !== null && missingScopes.length > 0;
    return {
      ok: !lacking,
      workspace: textOf(auth.team, 200),
      botName: textOf(auth.user, 200),
      problem: lacking ? 'scope_missing' : null,
      missingScopes,
    };
  }

  /* --------------------------------------------------------------- inbound */

  #onEnvelope(envelope: SlackEnvelope): void {
    const { payload } = envelope;
    const work =
      envelope.type === 'events_api'
        ? this.#onSlackEvent(payload)
        : envelope.type === 'interactive'
          ? this.#onInteraction(payload)
          : Promise.resolve();
    work.catch((err: unknown) =>
      this.#logger.warn({ type: envelope.type, ...reasonOf(err) }, 'slack event failed'),
    );
  }

  async #onSlackEvent(payload: Record<string, unknown>): Promise<void> {
    const eventId = str(payload.event_id);
    const event = obj(payload.event);
    const type = str(event.type);
    if (eventId === null || (type !== 'app_mention' && type !== 'message')) return;
    // Edits, joins, deletions and every bot's messages (its own too) are not somebody's task.
    if (event.subtype !== undefined || event.bot_id !== undefined) return;
    const im = type === 'message';
    if (im && event.channel_type !== 'im') return;
    const user = str(event.user);
    const channel = str(event.channel);
    const ts = str(event.ts);
    const teamId = str(payload.team_id) ?? this.#workspace?.id ?? null;
    if (user === null || channel === null || ts === null || teamId === null) return;
    if (user === this.#workspace?.botUserId) return;
    if (!this.#store.takeEvent(`e:${eventId}`)) return;
    // K-440: an edited mention comes as a new event of the SAME message. A message is one task:
    // taken once by its own identity too, and for good when it is the root of a thread it opened.
    if (!this.#store.takeEvent(`m:${channel}:${ts}`)) return;
    if (this.#store.threadAt(channel, ts) !== null) return;

    const threadTs = str(event.thread_ts);
    let text = taskText(str(event.text, 100_000) ?? '', this.#workspace?.botUserId ?? null);
    // A direct message goes on with the channel's newest conversation; "yeni sohbet" opens another.
    const fresh = im && FRESH.test(text);
    if (fresh) text = text.replace(FRESH, '');
    /** The conversation this message goes on with, as the tables say right now. */
    const standing = (): SlackThread | null =>
      fresh
        ? null
        : ((threadTs !== null ? this.#store.threadAt(channel, threadTs) : null) ??
          (im ? this.#store.latestIn(channel) : null));
    const place: Place = { channel, threadTs: im ? undefined : (threadTs ?? ts) };
    // Only the asker sees a refusal. In a channel that is an ephemeral message (in the thread
    // when there is one already); a direct message is private as it is.
    const whisper = (sentence: string): Promise<void> =>
      im
        ? this.#post(place, { text: sentence, blocks: [] })
        : this.#whisper({ channel, threadTs: threadTs ?? undefined }, user, sentence);

    const person = await this.#person(user);
    // K-469: Slack was asked who this is; Studio may have been stopped meanwhile. Then nothing is
    // started and nothing is said (checked again after every wait below).
    if (this.#closed) return;
    if ('refusal' in person) return whisper(person.refusal);
    const { actor } = person;
    // K-438 (O3): the thread is read by everybody in the channel. Asked anew for every message
    // (a direct message has no other reader): shared with another company, or not known, nothing
    // starts and nothing goes on there.
    if (!im) {
      const audience = await this.#audience(channel, true);
      if (this.#closed) return;
      if (audience !== 'internal') return whisper(AUDIENCE_REFUSAL[audience]);
    }
    // K-469: the help is said only now, when it is known who asks and who reads the channel; in a
    // thread somebody else opened, to the asker alone.
    if (text === '') {
      const owner = standing()?.slackUserId ?? user;
      return owner === user
        ? this.#post(place, { text: HELP_TEXT, blocks: [] })
        : whisper(HELP_TEXT);
    }
    const request = {
      text: text.slice(0, MESSAGE_TEXT_MAX),
      clientRequestId: `slack-${createHash('sha256').update(eventId).digest('hex').slice(0, 40)}`,
    };

    const goOn = async (existing: SlackThread, seen: boolean): Promise<void> => {
      if (existing.slackUserId !== user) return whisper(SENTENCE.notOwner(existing.slackUserId));
      if (!seen) void this.#react(channel, ts);
      try {
        if (actor !== null)
          this.#ctx.identity.setConversationActor(existing.conversationId, actor.id);
        await as(actor, () => this.#ctx.engine.send(existing.conversationId, request));
      } catch (err) {
        await whisper(
          err instanceof AppError && err.code === 'conversation_busy'
            ? SENTENCE.busy
            : SENTENCE.failed(err instanceof AppError ? err.message : null),
        );
      }
    };
    // K-469: read after the waits above, not before them: a message that arrived meanwhile may
    // have opened the conversation this one goes on with.
    const existing = standing();
    if (existing !== null) return goOn(existing, false);

    if (actor !== null && this.#options.claudeAccounts !== null) {
      const account = await this.#options.claudeAccounts.status(actor.id);
      if (this.#closed) return;
      if (account.state !== 'connected') {
        const origin = this.#options.studioOrigin();
        return whisper(
          `${ACCOUNT_MISSING_TEXT[account.state]}${origin !== null ? ` ${origin}/settings` : ''}`,
        );
      }
    }
    void this.#react(channel, ts);
    try {
      const created = await as(actor, () =>
        this.#ctx.engine.create(
          request,
          (conversationId) => {
            // K-469: the engine waits (for the provider) before it writes. Looked at once more
            // here, in the creating transaction with no wait left: two direct messages in a row
            // are one conversation, two mentions in one thread one thread. Throwing undoes the
            // conversation that was about to be written.
            const meanwhile = standing();
            if (meanwhile !== null) throw new Overtaken(meanwhile);
            // In the creating transaction: the thread exists before the first event of the turn.
            this.#store.createThread({
              conversationId,
              teamId,
              channelId: channel,
              threadTs: threadTs ?? ts,
              kind: im ? 'im' : 'channel',
              slackUserId: user,
            });
            this.#tracked.add(conversationId);
          },
          { userId: actor?.id ?? null, device: null },
        ),
      );
      const conversationId = created.conversation.id;
      if (actor !== null) this.#ctx.identity.setConversationActor(conversationId, actor.id);
      this.#logger.info(
        { conversationId, kind: im ? 'im' : 'channel' },
        'slack started a conversation',
      );
      this.#touch(conversationId);
    } catch (err) {
      if (err instanceof Overtaken) return goOn(err.thread, true);
      // Capacity, the usage limit, no provider: said in the thread, in Studio's own words.
      this.#logger.info(reasonOf(err), 'slack could not start a conversation');
      await this.#post(place, {
        text: SENTENCE.failed(err instanceof AppError ? err.message : null),
        blocks: [],
      });
    }
  }

  /**
   * Who a Slack member is in Studio. Their e-mail address is read from Slack and kept in memory
   * for ten minutes; it is never stored or logged.
   */
  async #person(slackUserId: string): Promise<Person> {
    const member = await this.#member(slackUserId);
    if (member === 'foreign') return { refusal: SENTENCE.foreign };
    if (member === 'away') return { refusal: SENTENCE.slackAway };
    if (member === null) return { refusal: SENTENCE.noEmail };
    const { email } = member;
    if (!this.#pod)
      return (await this.#secrets.allowed()).includes(email)
        ? { actor: null }
        : { refusal: SENTENCE.notAllowed };
    const known = this.#ctx.identity.named(email);
    if (known === null) {
      const text = this.#ctx.identity.find(email) === null ? 'unknownPerson' : 'signInAgain';
      return { refusal: SENTENCE[text](this.#options.studioOrigin()) };
    }
    // K-429 / K-427: never an administrator from Slack, as through the MCP server.
    return {
      actor: this.#ctx.roles.assign(
        this.#admins.size > 0 ? { ...known, vaultReadOnly: true } : known,
      ),
    };
  }

  async #member(slackUserId: string): Promise<Member> {
    const cached = this.#members.get(slackUserId);
    if (cached && Date.now() - cached.at < EMAIL_TTL_MS) return cached.member;
    let member: Member = null;
    try {
      const answer = await this.#client.call('users.info', 'bot', { user: slackUserId });
      const user = obj(answer.user);
      const email = str(obj(user.profile).email, 254);
      // K-469: the connection is being opened again and its workspace is not known yet: whose
      // member this is cannot be told. Nothing is remembered; the next message asks again.
      if (this.#workspace === null) return 'away';
      if (!this.#isOurs(user)) member = 'foreign';
      else if (user.is_bot !== true && user.deleted !== true && email !== null)
        member = { email: email.trim().toLowerCase() };
    } catch (err) {
      this.#logger.warn(reasonOf(err), 'slack member could not be read');
      // Slack's own "no" (a missing scope, an unknown member) lasts; anything else passes.
      return err instanceof SlackError && err.failure === 'api' ? null : 'away';
    }
    if (this.#members.size > 2000) this.#members.clear();
    this.#members.set(slackUserId, { member, at: Date.now() });
    return member;
  }

  /**
   * K-438 (O3): who a channel is shared with (`conversations.info`). `fresh`: asked now; otherwise
   * a reading of the last minute will do. Only what Slack says in so many words counts as
   * `internal`: an answer without the field is `unreadable`.
   */
  async #audience(channel: string, fresh = false): Promise<Audience> {
    const cached = this.#audiences.get(channel);
    if (cached !== undefined && !fresh) {
      const known = cached.audience === 'internal' || cached.audience === 'shared';
      const ttl = known ? this.#audienceTtl : Math.min(this.#audienceTtl, AUDIENCE_FAILED_TTL_MS);
      if (Date.now() - cached.at < ttl) return cached.audience;
    }
    let audience: Audience;
    try {
      const info = obj((await this.#client.call('conversations.info', 'bot', { channel })).channel);
      audience =
        info.is_ext_shared === true || info.is_pending_ext_shared === true
          ? 'shared'
          : info.is_ext_shared === false
            ? 'internal'
            : 'unreadable';
    } catch (err) {
      this.#logger.warn(reasonOf(err), 'slack channel could not be read');
      audience =
        err instanceof SlackError && err.failure === 'api'
          ? err.code === 'missing_scope'
            ? 'no_scope'
            : 'unreadable'
          : 'away';
    }
    if (this.#audiences.size > 2000) this.#audiences.clear();
    this.#audiences.set(channel, { audience, at: Date.now() });
    return audience;
  }

  /**
   * A channel shared with another company (Slack Connect) carries its members too, and what
   * address their profile shows is that company's word: only this workspace's members, or those of
   * the same Enterprise Grid, are somebody here.
   */
  #isOurs(user: Record<string, unknown>): boolean {
    const workspace = this.#workspace;
    if (workspace === null || user.is_stranger === true) return false;
    if (str(user.team_id) === workspace.id) return true;
    const enterprise = str(obj(user.enterprise_user).enterprise_id);
    return enterprise !== null && enterprise === workspace.enterpriseId;
  }

  async #onInteraction(payload: Record<string, unknown>): Promise<void> {
    const type = str(payload.type);
    const user = str(obj(payload.user).id);
    if (user === null) return;
    if (type === 'view_submission') {
      const view = obj(payload.view);
      const viewId = str(view.id);
      if (view.callback_id !== ANSWER_VIEW || viewId === null) return;
      if (!this.#store.takeEvent(`v:${viewId}`)) return;
      const question = this.#question(obj(jsonOf(str(view.private_metadata, 3000))).q);
      if (question === null) return;
      const answers = answersOfView(question, obj(view.state).values);
      return this.#answer(question, user, answers);
    }
    if (type !== 'block_actions') return;
    const action = obj(Array.isArray(payload.actions) ? payload.actions[0] : null);
    const actionId = str(action.action_id);
    const triggerId = str(payload.trigger_id, 1000);
    if (actionId === null || triggerId === null || actionId.startsWith(ACTION.link)) return;
    if (!this.#store.takeEvent(`a:${createHash('sha256').update(triggerId).digest('hex')}`)) return;

    if (actionId === ACTION.stop) return this.#stopFrom(str(action.value), user);
    const raw = str(action.value, 2000) ?? str(obj(action.selected_option).value, 2000);
    const data = obj(jsonOf(raw));
    const question = this.#question(data.q);
    if (question === null) return;
    if (actionId === ACTION.write) {
      // The window must be opened within three seconds of the click: nothing is asked of Slack
      // before it. Whose question it is comes from Studio's own tables.
      const thread = this.#store.threadOfConversation(question.conversationId);
      if (thread === null) return;
      if (thread.slackUserId !== user)
        return this.#whisper(placeOf(thread), user, SENTENCE.notYourQuestion);
      if (question.status !== 'open' || !answerableInSlack(question))
        return this.#whisper(placeOf(thread), user, SENTENCE.closedQuestion);
      await this.#client.call('views.open', 'bot', {
        trigger_id: triggerId,
        view: answerView(question),
      });
      return;
    }
    if (actionId === ACTION.pick || actionId.startsWith(ACTION.answer))
      return this.#answer(question, user, answerOfOption(question, data.o));
  }

  #question(id: unknown): AgentQuestion | null {
    if (typeof id !== 'string') return null;
    try {
      return this.#ctx.agents.runtime.question(id);
    } catch {
      return null;
    }
  }

  async #answer(
    question: AgentQuestion,
    user: string,
    answers: SlackAnswer[] | null,
  ): Promise<void> {
    const thread = this.#store.threadOfConversation(question.conversationId);
    if (thread === null) return;
    const place = placeOf(thread);
    if (thread.slackUserId !== user) return this.#whisper(place, user, SENTENCE.notYourQuestion);
    // A secret is never taken from Slack, whatever a hand-made payload says.
    if (question.status !== 'open' || !answerableInSlack(question))
      return this.#whisper(place, user, SENTENCE.closedQuestion);
    if (answers === null) return this.#whisper(place, user, SENTENCE.emptyAnswer);
    const person = await this.#person(user);
    if ('refusal' in person) return this.#whisper(place, user, person.refusal);
    const { actor } = person;
    try {
      if (actor !== null)
        this.#ctx.identity.setConversationActor(question.conversationId, actor.id);
      await as(actor, () => this.#ctx.agents.runtime.answerQuestionDirect(question.id, answers));
    } catch (err) {
      await this.#whisper(
        place,
        user,
        err instanceof AppError && err.statusCode === 409
          ? SENTENCE.closedQuestion
          : SENTENCE.failed(err instanceof AppError ? err.message : null),
      );
    }
  }

  async #stopFrom(conversationId: string | null, user: string): Promise<void> {
    const thread =
      conversationId === null ? null : this.#store.threadOfConversation(conversationId);
    if (thread === null) return;
    const place = placeOf(thread);
    if (thread.slackUserId !== user) return this.#whisper(place, user, SENTENCE.notYourRun);
    const person = await this.#person(user);
    if ('refusal' in person) return this.#whisper(place, user, person.refusal);
    const id = thread.conversationId;
    let stopped = false;
    try {
      stopped = (await as(person.actor, () => this.#ctx.engine.cancel(id))).cancelled;
      // A run that waits for an answer has no running turn to cancel: it is stopped itself.
      for (const run of this.#ctx.execution.runs.list({ conversationId: id, limit: 20 }))
        if (!isRunTerminal(run.state)) {
          await as(person.actor, () => this.#ctx.execution.runs.stop(run.id, 'owner'));
          stopped = true;
        }
    } catch (err) {
      this.#logger.warn({ conversationId: id, ...reasonOf(err) }, 'slack stop failed');
    }
    if (!stopped) return this.#whisper(place, user, SENTENCE.nothingToStop);
    this.#liveOf(id).ended = 'stopped';
    this.#touch(id);
  }

  /* ---------------------------------------------------------- Studio → Slack */

  #onEvent(event: ExecutionEvent): void {
    const id = event.sessionId;
    if (id === null || !this.#tracked.has(id)) return;
    switch (event.type) {
      case 'conversation.deleted':
        this.#tracked.delete(id);
        this.#forget(id);
        return;
      case 'message.started':
        this.#liveOf(id).ended = null;
        return this.#touch(id);
      case 'run.created':
      case 'run.queue':
      case 'run.case.updated':
      case 'run.step.updated':
        return this.#touch(id);
      case 'run.state':
        // While an answer is being written, its end tells the result, with the agent's words. Asked
        // now and not in the queue: Slack may be slow, and the answer over when the turn comes.
        if (isRunTerminal(event.payload.state) && !this.#answering(id))
          this.#enqueue(id, () => this.#closeTurn(id, null));
        return this.#touch(id);
      case 'graph.updated':
      case 'agent.run.completed':
      case 'agent.run.failed':
      case 'agent.run.cancelled':
        // K-469: work behind the answer (a task graph, a specialist) may have been the last of
        // the request: what the whole came to can be said now.
        return this.#enqueue(id, () => this.#tellWhole(id));
      case 'question.asked': {
        const questionId = event.payload.questionId;
        this.#enqueue(id, () => this.#postQuestion(id, questionId));
        return this.#touch(id);
      }
      case 'question.answered': {
        const { questionId, status } = event.payload;
        this.#enqueue(id, () => this.#closeQuestion(id, questionId, status));
        return this.#touch(id);
      }
      case 'message.completed': {
        const messageId = event.payload.messageId;
        this.#enqueue(id, () => this.#closeTurn(id, { messageId, failure: null }));
        return this.#touch(id);
      }
      case 'message.failed': {
        const { messageId, error } = event.payload;
        this.#liveOf(id).ended = 'failed';
        this.#enqueue(id, () => this.#closeTurn(id, { messageId, failure: error.message }));
        return this.#touch(id);
      }
      case 'message.cancelled':
        // `shutdown`: nobody stopped it; Studio is going down, or found it cut off as it started.
        this.#liveOf(id).ended = event.payload.reason === 'shutdown' ? 'interrupted' : 'stopped';
        this.#enqueue(id, () => this.#closeTurn(id, null));
        return this.#touch(id);
      default:
    }
  }

  #liveOf(conversationId: string): Live {
    let live = this.#live.get(conversationId);
    if (!live) {
      live = {
        lastSentAt: 0,
        lastSent: '',
        timer: null,
        ended: null,
        owed: new Map(),
        retry: null,
        retries: 0,
      };
      this.#live.set(conversationId, live);
    }
    return live;
  }

  #forget(conversationId: string): void {
    const live = this.#live.get(conversationId);
    if (live?.timer) clearTimeout(live.timer);
    if (live?.retry) clearTimeout(live.retry);
    this.#live.delete(conversationId);
  }

  #enqueue(conversationId: string, task: () => Promise<void>): void {
    if (this.#closed) return;
    const next = (this.#queues.get(conversationId) ?? Promise.resolve())
      .then(task)
      .catch((err: unknown) =>
        this.#logger.warn({ conversationId, ...reasonOf(err) }, 'slack message failed'),
      )
      .finally(() => {
        if (this.#queues.get(conversationId) === next) this.#queues.delete(conversationId);
      });
    this.#queues.set(conversationId, next);
  }

  /** The status message is due: at once the first time, then at most once per interval. */
  #touch(conversationId: string): void {
    if (this.#closed) return;
    const live = this.#liveOf(conversationId);
    if (live.timer !== null) return;
    // The first one takes its place in the queue now: the status opens the thread, before
    // whatever a quick answer says.
    if (live.lastSentAt === 0) {
      live.lastSentAt = Date.now();
      return this.#enqueue(conversationId, () => this.#sendStatus(conversationId));
    }
    const wait = Math.max(0, live.lastSentAt + this.#interval - Date.now());
    live.timer = setTimeout(() => {
      live.timer = null;
      // An edit that was on its way when this was set has arrived since: the wait counts from then.
      if (Date.now() < live.lastSentAt + this.#interval) return this.#touch(conversationId);
      this.#enqueue(conversationId, () => this.#sendStatus(conversationId));
    }, wait);
    live.timer.unref();
  }

  async #sendStatus(conversationId: string): Promise<void> {
    const thread = this.#store.threadOfConversation(conversationId);
    const record = this.#ctx.stores.conversations.getConversation(conversationId);
    if (thread === null || !record) return;
    const live = this.#liveOf(conversationId);
    const runs = this.#ctx.execution.runs.list({ conversationId, limit: 20 });
    const run = runs[0];
    const openQuestion = this.#ctx.agents.questions
      .listByConversation(conversationId)
      .some((question) => question.status === 'open');
    const working =
      record.conversation.activeMessageId !== null ||
      runs.some((item) => !isRunTerminal(item.state) && item.state !== 'waiting_for_input');
    // K-466: the test waits for a run slot or for the person's device.
    const queue = working ? this.#ctx.line.of(conversationId) : null;
    const phase: StatusPhase = openQuestion
      ? 'waiting'
      : queue !== null
        ? 'queued'
        : working
          ? 'working'
          : (live.ended ?? this.#endedAs(conversationId, run));
    const origin = this.#options.studioOrigin();
    // K-440: the result's own message was claimed and nothing is known of it (the send was cut
    // off; it is not sent again). This message can be edited any number of times: it tells.
    const lost =
      run !== undefined &&
      isRunTerminal(run.state) &&
      phase !== 'working' &&
      phase !== 'queued' &&
      phase !== 'waiting' &&
      this.#store.postTs(conversationId, `result:${run.id}`) === null;
    const report = lost ? await this.#report(run.id) : undefined;
    const message = statusMessage({
      conversationId,
      title: run?.title ?? record.conversation.title,
      phase,
      counts: run?.counts ?? null,
      activity:
        queue?.message ?? (run !== undefined && !isRunTerminal(run.state) ? run.currentStep : null),
      watchUrl: origin === null ? null : `${origin}/c/${conversationId}`,
      result:
        run === undefined || report === undefined
          ? null
          : {
              label: verdictLabel(report),
              request: this.#ctx.reports.requestBeside(run),
              reportUrl: origin === null ? null : `${origin}/runs/${run.id}/report`,
            },
    });
    const body = JSON.stringify(message);
    if (body === live.lastSent) return;
    live.lastSentAt = Date.now();
    const sent = await this.#say(thread, 'status', message, true);
    if (sent) {
      live.lastSent = body;
      live.lastSentAt = Date.now();
    }
  }

  /**
   * How the work that is over ended, from what is stored: `live.ended` is only this process's
   * memory of it, and a restart must not turn "Durduruldu" into "Bitti". The newest answer says
   * it; a run stopped while it waited (its answer had ended well) says it for that answer.
   */
  #endedAs(
    conversationId: string,
    run: TestRun | undefined,
  ): 'stopped' | 'failed' | 'interrupted' | 'done' {
    const last = this.#ctx.stores.conversations
      .listMessages(conversationId, { limit: 6 })
      .items.findLast((item) => item.message.role === 'assistant')?.message;
    if (last?.status === 'cancelled') return 'stopped';
    if (last?.status === 'interrupted') return 'interrupted';
    if (last?.status === 'failed') return 'failed';
    const ofThisAnswer =
      run !== undefined && (last === undefined || run.createdAt >= last.createdAt);
    return ofThisAnswer && run.state === 'cancelled' ? 'stopped' : 'done';
  }

  async #postQuestion(conversationId: string, questionId: string): Promise<void> {
    const thread = this.#store.threadOfConversation(conversationId);
    const question = this.#question(questionId);
    if (thread === null || question === null || question.status !== 'open') return;
    const origin = this.#options.studioOrigin();
    await this.#say(
      thread,
      `question:${questionId}`,
      questionMessage(question, {
        studioUrl: origin === null ? null : `${origin}/c/${conversationId}`,
      }),
    );
  }

  /** Answered anywhere (Slack, the web, Claude) or dismissed: the buttons go. */
  async #closeQuestion(
    conversationId: string,
    questionId: string,
    status: 'answered' | 'dismissed',
  ): Promise<void> {
    const thread = this.#store.threadOfConversation(conversationId);
    const question = this.#question(questionId);
    const key = `question:${questionId}`;
    if (thread === null || question === null) return;
    if (typeof this.#store.postTs(conversationId, key) !== 'string') return;
    await this.#say(thread, key, closedQuestionMessage(question, status), true);
  }

  #answering(conversationId: string): boolean {
    const record = this.#ctx.stores.conversations.getConversation(conversationId);
    return (record?.conversation.activeMessageId ?? null) !== null;
  }

  /**
   * An answer ended (`turn`), or a run ended. While another answer is running nothing is said yet.
   * Each ended run gets its one result message; the agent's last words go with the newest, and so
   * does what the request came to as a whole. An answer without a run is only what the agent said.
   */
  async #closeTurn(
    conversationId: string,
    turn: { messageId: string; failure: string | null } | null,
  ): Promise<void> {
    const thread = this.#store.threadOfConversation(conversationId);
    const record = this.#ctx.stores.conversations.getConversation(conversationId);
    if (thread === null || !record || record.conversation.activeMessageId !== null) return;
    const answer = turn === null ? null : this.#answerText(conversationId, turn.messageId);
    const ended = this.#ctx.execution.runs
      .list({ conversationId, limit: 20 })
      .filter(
        (run) =>
          isRunTerminal(run.state) &&
          this.#store.postTs(conversationId, `result:${run.id}`) === undefined,
      )
      .reverse();
    const newest = ended.at(-1);
    for (const run of ended) await this.#postResult(thread, run, run === newest, answer);
    if (turn === null) return;
    const key = `answer:${turn.messageId}`;
    if (turn.failure !== null)
      await this.#say(thread, key, { text: SENTENCE.answerFailed(turn.failure), blocks: [] });
    else if (ended.length === 0 && answer !== null) {
      const message = answerMessage(answer, this.#options.studioOrigin());
      if (message !== null) await this.#say(thread, key, message);
    }
  }

  #answerText(conversationId: string, messageId: string): string | null {
    const record = this.#ctx.stores.conversations.getMessage(conversationId, messageId);
    if (!record) return null;
    const text = messageText(this.#ctx.engine.live(record)).trim();
    return text === '' ? null : text;
  }

  /**
   * K-469: while a task graph is at work behind the answer, each run's result is written as it
   * ends and says nothing of the whole request (more may come). When that work is over, one line
   * after the last result says it, if it is not what that run came to. Once: the line has a key
   * of its own, which a result that already carried it has taken.
   */
  async #tellWhole(conversationId: string): Promise<void> {
    const thread = this.#store.threadOfConversation(conversationId);
    const run = this.#ctx.execution.runs.list({ conversationId, limit: 20 })[0];
    if (thread === null || run === undefined || this.#answering(conversationId)) return;
    const key = `whole:${run.id}`;
    // Only after the run's own result is in the thread, and only if nothing was said yet.
    if (typeof this.#store.postTs(conversationId, `result:${run.id}`) !== 'string') return;
    if (this.#store.postTs(conversationId, key) !== undefined) return;
    const request = this.#ctx.reports.requestBeside(run);
    if (request !== null) await this.#say(thread, key, wholeMessage(request));
  }

  /** `last`: the newest of the runs told now. The agent's words and the request's result go with it. */
  async #postResult(
    thread: SlackThread,
    run: TestRun,
    last: boolean,
    answer: string | null,
  ): Promise<void> {
    const report = await this.#report(run.id);
    const origin = this.#options.studioOrigin();
    const agentText = last ? answer : null;
    const request = last && report !== undefined ? this.#ctx.reports.requestBeside(run) : null;
    // K-469: this message says what the whole request came to; the line is not said again.
    if (request !== null) this.#store.claimPost(thread.conversationId, `whole:${run.id}`);
    await this.#say(
      thread,
      `result:${run.id}`,
      report !== undefined
        ? resultMessage({
            report,
            request,
            agentText,
            studioOrigin: origin,
            reportUrl: origin === null ? null : `${origin}/runs/${run.id}/report`,
          })
        : // K-439: no report, but never a thread that ends on "Bitti" with no result.
          resultMissingMessage({
            title: run.title,
            agentText,
            studioOrigin: origin,
            studioUrl: origin === null ? null : `${origin}/c/${thread.conversationId}`,
          }),
    );
  }

  /** The exported report: every text in it went through the report's own masking again. */
  async #report(runId: string): Promise<RunReport | undefined> {
    try {
      return await this.#ctx.reports.exported(runId);
    } catch (err) {
      this.#logger.warn({ runId, ...reasonOf(err) }, 'slack could not read the report');
      return undefined;
    }
  }

  /**
   * K-440: `key` was not posted and Slack said so by limiting (or it is an edit, which may be
   * repeated): it is owed. Sent again after a wait that doubles, a few times, and whenever the
   * connection comes back; a restart's look (`#reconcile`) takes over what is left.
   */
  #owe(conversationId: string, key: string, message: SlackMessage): void {
    const live = this.#liveOf(conversationId);
    live.owed.set(key, message);
    if (this.#closed || live.retry !== null || live.retries >= OWED_RETRIES_MAX) return;
    const wait = this.#retryMs * 2 ** live.retries;
    live.retries += 1;
    live.retry = setTimeout(() => {
      live.retry = null;
      this.#enqueue(conversationId, () => this.#payOwed(conversationId));
    }, wait);
    live.retry.unref();
  }

  async #payOwed(conversationId: string): Promise<void> {
    const thread = this.#store.threadOfConversation(conversationId);
    const live = this.#live.get(conversationId);
    if (thread === null || live === undefined) return;
    const owed = [...live.owed];
    live.owed.clear();
    for (const [key, message] of owed) {
      // The status is said as it is now; a question only while it is still open.
      if (key === 'status') await this.#sendStatus(conversationId);
      else if (
        !key.startsWith('question:') ||
        this.#question(key.slice('question:'.length))?.status === 'open'
      )
        await this.#say(thread, key, message);
    }
    if (live.owed.size === 0) live.retries = 0;
  }

  /** After a restart: what the threads of the last day still miss. */
  async #reconcile(): Promise<void> {
    if (this.#state === 'off') return;
    const since = new Date(Date.now() - RECONCILE_WINDOW_MS).toISOString();
    for (const thread of this.#store.threadsSince(since)) {
      const id = thread.conversationId;
      for (const question of this.#ctx.agents.questions.listByConversation(id))
        if (
          question.status === 'open' &&
          this.#store.postTs(id, `question:${question.id}`) === undefined
        )
          this.#enqueue(id, () => this.#postQuestion(id, question.id));
      this.#enqueue(id, () => this.#closeTurn(id, null));
      if (typeof this.#store.postTs(id, 'status') === 'string') this.#touch(id);
    }
  }

  /* ----------------------------------------------------------------- saying */

  /**
   * One keyed message of a thread. Claimed before it is sent; `edit`: a later version replaces the
   * sent one (`chat.update`). False: nothing was sent now.
   */
  async #say(
    thread: SlackThread,
    key: string,
    message: SlackMessage,
    edit = false,
  ): Promise<boolean> {
    // K-438 (O3): a thread's channel may have been shared with another company since it was
    // opened. Then nothing that carries content goes there any more (a status, a question, a
    // result, the agent's words): one notice instead, with the way to Studio. Not known is not
    // sent either; when Slack merely did not answer, the message is owed.
    // Asked anew for every message: a reading that was true a while ago would let content into a
    // channel shared since. The one exception is the edit of a status message that is already
    // there (every few seconds while a run goes on), which relies on a reading of the last minute.
    // K-469: a message whose first sending was cut off is claimed without a `ts`: it is neither
    // sent again nor can it be edited, so Slack is not asked about the channel for it either.
    if (this.#store.postTs(thread.conversationId, key) === null) return false;
    if (thread.kind === 'channel') {
      const statusEdit =
        edit &&
        key === 'status' &&
        typeof this.#store.postTs(thread.conversationId, key) === 'string';
      const audience = await this.#audience(thread.channelId, !statusEdit);
      if (audience === 'shared') {
        const origin = this.#options.studioOrigin();
        await this.#send(
          thread,
          'shared',
          sharedNoticeMessage(origin === null ? null : `${origin}/c/${thread.conversationId}`),
        );
      } else if (audience === 'away' && (!edit || key === 'status'))
        this.#owe(thread.conversationId, key, message);
      if (audience !== 'internal') return false;
    }
    return this.#send(thread, key, message, edit);
  }

  async #send(
    thread: SlackThread,
    key: string,
    message: SlackMessage,
    edit = false,
  ): Promise<boolean> {
    const id = thread.conversationId;
    const known = this.#store.postTs(id, key);
    const body = {
      channel: thread.channelId,
      text: message.text,
      ...(message.blocks.length > 0 ? { blocks: message.blocks } : {}),
    };
    if (known === undefined) {
      if (!this.#store.claimPost(id, key)) return false;
      try {
        const answer = await this.#client.call('chat.postMessage', 'bot', {
          ...body,
          ...(thread.kind === 'channel' ? { thread_ts: thread.threadTs } : {}),
          unfurl_links: false,
          unfurl_media: false,
        });
        const ts = str(answer.ts);
        if (ts !== null) this.#store.setPostTs(id, key, ts);
        return true;
      } catch (err) {
        // Slack said no, or limited us to the end: nothing was posted and the claim is given back;
        // a limited message is owed and sent later. Anything else (a cut connection) may have
        // posted it: the claim stays, so it is never sent twice, and the status message, whose
        // edit can be repeated, tells the result instead.
        const failure = err instanceof SlackError ? err.failure : null;
        if (failure === 'api' || failure === 'rate_limited') this.#store.releasePost(id, key);
        if (failure === 'rate_limited') this.#owe(id, key, message);
        else if (failure !== 'api' && key.startsWith('result:')) this.#touch(id);
        this.#logger.warn(
          { conversationId: id, key: keyKind(key), ...reasonOf(err) },
          'slack post failed',
        );
        return false;
      }
    }
    if (!edit || known === null) return false;
    try {
      await this.#client.call('chat.update', 'bot', { ...body, ts: known });
      return true;
    } catch (err) {
      // An edit can be repeated: what Slack did not take is owed, or a thread whose work ended
      // while Slack was away would say "Çalışıyor" until a restart.
      const refused = err instanceof SlackError && err.failure === 'api';
      if (!refused && key === 'status') this.#owe(id, key, message);
      this.#logger.warn(
        { conversationId: id, key: keyKind(key), ...reasonOf(err) },
        'slack edit failed',
      );
      return false;
    }
  }

  /** A message that is nobody's record: the help, a sentence about why nothing started. */
  async #post(place: Place, message: SlackMessage): Promise<void> {
    try {
      await this.#client.call('chat.postMessage', 'bot', {
        channel: place.channel,
        text: message.text,
        ...(message.blocks.length > 0 ? { blocks: message.blocks } : {}),
        ...(place.threadTs !== undefined ? { thread_ts: place.threadTs } : {}),
        unfurl_links: false,
        unfurl_media: false,
      });
    } catch (err) {
      this.#logger.warn(reasonOf(err), 'slack post failed');
    }
  }

  /** Seen by one member only. */
  async #whisper(place: Place, user: string, text: string): Promise<void> {
    try {
      await this.#client.call('chat.postEphemeral', 'bot', {
        channel: place.channel,
        user,
        text,
        ...(place.threadTs !== undefined ? { thread_ts: place.threadTs } : {}),
      });
    } catch (err) {
      this.#logger.warn(reasonOf(err), 'slack ephemeral failed');
    }
  }

  /** "Seen": the eyes on the message that was taken. */
  async #react(channel: string, timestamp: string): Promise<void> {
    try {
      await this.#client.call('reactions.add', 'bot', { channel, timestamp, name: 'eyes' });
    } catch (err) {
      this.#logger.debug(reasonOf(err), 'slack reaction failed');
    }
  }
}

const as = <T>(actor: Actor | null, work: () => T): T =>
  actor === null ? work() : runAs(actor, work);

/** K-469: another message opened the conversation this one was about to open. */
class Overtaken extends Error {
  readonly thread: SlackThread;
  constructor(thread: SlackThread) {
    super('overtaken');
    this.thread = thread;
  }
}

/** In a channel the ephemeral message is in the thread; a direct message has none. */
const placeOf = (thread: SlackThread): Place => ({
  channel: thread.channelId,
  threadTs: thread.kind === 'channel' ? thread.threadTs : undefined,
});

/** `question:<id>` → `question`: the log names the kind, not the id's worth of text. */
const keyKind = (key: string): string => key.split(':', 1)[0] ?? key;

/** What a log line may say about a failure: Slack's code, or the error's class. Never a text. */
const reasonOf = (err: unknown): { failure: string; code?: string } =>
  err instanceof SlackError
    ? { failure: err.failure, code: err.code }
    : { failure: err instanceof Error ? err.name : typeof err };

const jsonOf = (text: string | null): unknown => {
  if (text === null) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
};
