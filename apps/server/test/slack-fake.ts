/**
 * Fake Slack: the Web API methods Studio calls and a Socket Mode socket, in the shapes Slack's
 * reference documents (docs.slack.dev, read 31.12.2026). For tests only; not part of the product.
 * In-memory state, binds to 127.0.0.1 on a port the system gives.
 *
 * Every id, name and address here is made up. A token is never kept: a request is recorded with
 * whose token it carried, not with the value.
 */
import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { WebSocketServer } from 'ws';
import type WebSocket from 'ws';

/** Put together from parts, so that a secret scanner does not take them for real tokens. */
export const FAKE_BOT_TOKEN = ['xoxb', 'uydurma', 'bot', 'belirteci', '0123456789'].join('-');
export const FAKE_APP_TOKEN = ['xapp', 'uydurma', 'uygulama', 'belirteci', '0123456789'].join('-');
export const FAKE_TEAM = { id: 'T0UYDURMA', name: 'Uydurma Takım' };
export const FAKE_BOT = { userId: 'U0BOT', name: 'jarqa_studio', botId: 'B0BOT' };

export interface FakeCall {
  method: string;
  auth: 'bot' | 'app' | 'invalid' | 'none';
  /** The form fields; JSON-encoded ones (`blocks`, `view`) are parsed. */
  args: Record<string, unknown>;
}

export interface FakeMessage {
  channel: string;
  ts: string;
  threadTs: string | null;
  text: string;
  blocks: Record<string, unknown>[];
  /** How often `chat.update` replaced it. */
  edits: number;
  /** When each version arrived (ms): the post, then every edit. */
  at: number[];
}

export interface FakeFault {
  method: string;
  times?: number;
  /** An HTTP status instead of an answer (429 with `retryAfterSec`). */
  status?: number;
  retryAfterSec?: number;
  /** `ok: false` with this error word. */
  error?: string;
  /** The connection is cut without an answer. `afterDone`: the call is carried out first. */
  drop?: boolean;
  afterDone?: boolean;
  /** The call is carried out and answered, this much later. */
  delayMs?: number;
}

export interface FakeSlack {
  /** `STUDIO_SLACK_API_BASE`. */
  apiBase: string;
  calls: FakeCall[];
  messages: FakeMessage[];
  ephemerals: { channel: string; user: string; text: string; threadTs: string | null }[];
  reactions: { channel: string; timestamp: string; name: string }[];
  views: { triggerId: string; view: Record<string, unknown> }[];
  /** Envelope ids Studio acknowledged, with the ms it took. */
  acks: { envelopeId: string; afterMs: number }[];
  members: Map<
    string,
    /** `team`: another workspace's member, in a shared channel; `enterprise`: their Grid. */
    { email: string | null; bot?: boolean; team?: string; enterprise?: string; stranger?: true }
  >;
  /** The Enterprise Grid of the workspace; null (as here) outside of one. */
  enterprise: string | null;
  /**
   * What `conversations.info` says of a channel. One that is not listed is a plain channel of the
   * workspace. `ext`: shared with another company (Slack Connect); `pendingExt`: about to be;
   * `org`: shared between workspaces of the same organization.
   */
  channels: Map<string, { ext?: boolean; pendingExt?: boolean; org?: boolean; bare?: boolean }>;
  /**
   * The bot token's scopes: sent as `x-oauth-scopes` with every answer to it, and what
   * `conversations.info` needs. Null: no such header, and nothing is refused for a scope.
   */
  scopes: string[] | null;
  faults: FakeFault[];
  /** While it is pending, a posted message is not answered: a slow Slack. */
  hold: Promise<void> | null;
  /** K-469: every new socket is told to `disconnect` with this reason right after its `hello`. */
  kick: 'warning' | 'refresh_requested' | null;
  /** How many sockets Studio has open right now, and how many it ever opened. */
  connections(): number;
  opened(): number;
  /** Resolves when a socket is open and greeted. */
  connected(): Promise<void>;
  /** Sends an event as Socket Mode wraps it. Returns the envelope id. */
  event(
    event: Record<string, unknown>,
    options?: { eventId?: string; envelopeId?: string },
  ): string;
  mention(input: {
    user: string;
    channel: string;
    text: string;
    ts?: string;
    threadTs?: string;
    eventId?: string;
  }): { ts: string; eventId: string };
  dm(input: { user: string; channel: string; text: string; ts?: string; threadTs?: string }): {
    ts: string;
  };
  /** A pressed button or a chosen list option of one of the bot's messages. */
  click(input: {
    user: string;
    message: FakeMessage;
    actionId: string;
    /** A list: the chosen option's value. */
    selected?: string;
    triggerId?: string;
  }): string;
  /** The answer window, sent. `values`: `view.state.values`. */
  submit(input: { user: string; view: Record<string, unknown>; values: unknown }): void;
  /** Slack's own `disconnect` message on every open socket. */
  disconnect(reason: 'warning' | 'refresh_requested' | 'link_disabled'): void;
  /** Cuts every open socket without a word. */
  drop(): void;
  close(): Promise<void>;
}

const read = (request: IncomingMessage): Promise<string> =>
  new Promise((resolve) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
  });

const maybeJson = (value: string): unknown => {
  if (!/^[[{]/.test(value)) return value;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
};

export async function startFakeSlack(): Promise<FakeSlack> {
  let counter = 0;
  let everOpened = 0;
  const nextTs = (): string => {
    counter += 1;
    return `1798761600.${String(counter).padStart(6, '0')}`;
  };
  const sockets = new Set<WebSocket>();
  const sentAt = new Map<string, number>();
  const waiters: (() => void)[] = [];

  const fake: FakeSlack = {
    apiBase: '',
    calls: [],
    messages: [],
    ephemerals: [],
    reactions: [],
    views: [],
    acks: [],
    members: new Map(),
    enterprise: null,
    channels: new Map(),
    scopes: [
      'app_mentions:read',
      'channels:read',
      'chat:write',
      'groups:read',
      'im:history',
      'reactions:write',
      'users:read',
      'users:read.email',
    ],
    faults: [],
    hold: null,
    kick: null,
    connections: () => sockets.size,
    opened: () => everOpened,
    connected: () =>
      sockets.size > 0 ? Promise.resolve() : new Promise((resolve) => waiters.push(resolve)),
    event(event, options = {}) {
      counter += 1;
      const envelopeId = options.envelopeId ?? `env-${counter}`;
      const eventId = options.eventId ?? `Ev${String(counter).padStart(8, '0')}`;
      return send(envelopeId, 'events_api', {
        token: 'ignored',
        team_id: FAKE_TEAM.id,
        api_app_id: 'A0UYDURMA',
        type: 'event_callback',
        event_id: eventId,
        event_time: 1798761600,
        event,
      });
    },
    mention({ user, channel, text, ts = nextTs(), threadTs, eventId }) {
      counter += 1;
      const id = eventId ?? `Ev${String(counter).padStart(8, '0')}`;
      fake.event(
        {
          type: 'app_mention',
          user,
          text,
          ts,
          channel,
          event_ts: ts,
          ...(threadTs !== undefined ? { thread_ts: threadTs } : {}),
        },
        { eventId: id },
      );
      return { ts, eventId: id };
    },
    dm({ user, channel, text, ts = nextTs(), threadTs }) {
      fake.event({
        type: 'message',
        channel,
        user,
        text,
        ts,
        event_ts: ts,
        channel_type: 'im',
        ...(threadTs !== undefined ? { thread_ts: threadTs } : {}),
      });
      return { ts };
    },
    click({ user, message, actionId, selected, triggerId }) {
      counter += 1;
      const trigger = triggerId ?? `trigger-${counter}`;
      const element = message.blocks
        .flatMap((block) => (Array.isArray(block.elements) ? block.elements : []))
        .find((item: { action_id?: string }) => item.action_id === actionId) as
        { type: string; value?: string } | undefined;
      if (!element) throw new Error(`no element ${actionId} in the message`);
      send(`env-${counter}`, 'interactive', {
        type: 'block_actions',
        trigger_id: trigger,
        user: { id: user, username: 'uydurma', team_id: FAKE_TEAM.id },
        team: { id: FAKE_TEAM.id },
        channel: { id: message.channel },
        container: { type: 'message', message_ts: message.ts, channel_id: message.channel },
        message: { ts: message.ts, bot_id: FAKE_BOT.botId },
        actions: [
          {
            action_id: actionId,
            block_id: 'b',
            type: element.type,
            action_ts: nextTs(),
            ...(selected !== undefined
              ? { selected_option: { value: selected } }
              : { value: element.value }),
          },
        ],
      });
      return trigger;
    },
    submit({ user, view, values }) {
      counter += 1;
      send(`env-${counter}`, 'interactive', {
        type: 'view_submission',
        team: { id: FAKE_TEAM.id },
        user: { id: user, username: 'uydurma' },
        view: { ...view, id: `V${counter}`, state: { values } },
      });
    },
    disconnect(reason) {
      for (const socket of sockets)
        socket.send(JSON.stringify({ type: 'disconnect', reason, debug_info: { host: 'fake' } }));
    },
    drop() {
      for (const socket of sockets) socket.terminate();
    },
    close: async () => {
      for (const socket of sockets) socket.terminate();
      wss.close();
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    },
  };

  function send(envelopeId: string, type: string, payload: Record<string, unknown>): string {
    // Like Slack: any open connection may get it; here the newest.
    const socket = [...sockets].at(-1);
    if (!socket) throw new Error('Studio has no socket open');
    sentAt.set(envelopeId, Date.now());
    socket.send(
      JSON.stringify({
        envelope_id: envelopeId,
        type,
        payload,
        accepts_response_payload: type === 'interactive',
      }),
    );
    return envelopeId;
  }

  /** `scopes`: whose token it was; Slack names the token's scopes with every answer. */
  const answer = (
    response: ServerResponse,
    body: Record<string, unknown>,
    auth: FakeCall['auth'] = 'none',
  ): void => {
    const scopes =
      auth === 'app'
        ? 'connections:write'
        : auth === 'bot'
          ? (fake.scopes?.join(',') ?? null)
          : null;
    response.writeHead(200, {
      'content-type': 'application/json; charset=utf-8',
      ...(scopes !== null ? { 'x-oauth-scopes': scopes } : {}),
    });
    response.end(JSON.stringify(body));
  };

  const METHODS: Record<string, (args: Record<string, unknown>) => Record<string, unknown>> = {
    'auth.test': () => ({
      ok: true,
      url: 'https://uydurma.slack.com/',
      team: FAKE_TEAM.name,
      team_id: FAKE_TEAM.id,
      ...(fake.enterprise === null ? {} : { enterprise_id: fake.enterprise }),
      user: FAKE_BOT.name,
      user_id: FAKE_BOT.userId,
      bot_id: FAKE_BOT.botId,
    }),
    'apps.connections.open': () => {
      counter += 1;
      return { ok: true, url: `${fake.apiBase.replace('http', 'ws')}/link/?ticket=t-${counter}` };
    },
    'users.info': ({ user }) => {
      const member = fake.members.get(String(user));
      if (!member) return { ok: false, error: 'user_not_found' };
      return {
        ok: true,
        user: {
          id: user,
          team_id: member.team ?? FAKE_TEAM.id,
          ...(member.enterprise === undefined
            ? {}
            : { enterprise_user: { enterprise_id: member.enterprise } }),
          ...(member.stranger === true ? { is_stranger: true } : {}),
          deleted: false,
          is_bot: member.bot === true,
          real_name: 'Uydurma Üye',
          profile: member.email === null ? {} : { email: member.email },
        },
      };
    },
    'conversations.info': ({ channel }) => {
      if (fake.scopes !== null && !fake.scopes.includes('channels:read'))
        return { ok: false, error: 'missing_scope', needed: 'channels:read', provided: '' };
      const known = fake.channels.get(String(channel)) ?? {};
      return {
        ok: true,
        channel: {
          id: channel,
          name: 'uydurma-kanal',
          is_channel: true,
          is_im: false,
          is_member: true,
          // `bare`: an answer without the sharing fields at all.
          ...(known.bare === true
            ? {}
            : {
                is_shared: known.ext === true || known.org === true,
                is_ext_shared: known.ext === true,
                is_org_shared: known.org === true,
                is_pending_ext_shared: known.pendingExt === true,
              }),
        },
      };
    },
    'chat.postMessage': (args) => {
      const ts = nextTs();
      fake.messages.push({
        channel: String(args.channel),
        ts,
        threadTs: typeof args.thread_ts === 'string' ? args.thread_ts : null,
        text: String(args.text ?? ''),
        blocks: Array.isArray(args.blocks) ? (args.blocks as Record<string, unknown>[]) : [],
        edits: 0,
        at: [Date.now()],
      });
      return { ok: true, channel: args.channel, ts };
    },
    'chat.update': (args) => {
      const message = fake.messages.find(
        (item) => item.channel === args.channel && item.ts === args.ts,
      );
      if (!message) return { ok: false, error: 'message_not_found' };
      message.text = String(args.text ?? '');
      message.blocks = Array.isArray(args.blocks) ? (args.blocks as Record<string, unknown>[]) : [];
      message.edits += 1;
      message.at.push(Date.now());
      return { ok: true, channel: args.channel, ts: args.ts };
    },
    'chat.postEphemeral': (args) => {
      fake.ephemerals.push({
        channel: String(args.channel),
        user: String(args.user),
        text: String(args.text ?? ''),
        threadTs: typeof args.thread_ts === 'string' ? args.thread_ts : null,
      });
      return { ok: true, message_ts: nextTs() };
    },
    'reactions.add': (args) => {
      fake.reactions.push({
        channel: String(args.channel),
        timestamp: String(args.timestamp),
        name: String(args.name),
      });
      return { ok: true };
    },
    'views.open': (args) => {
      fake.views.push({
        triggerId: String(args.trigger_id),
        view: args.view as Record<string, unknown>,
      });
      return { ok: true, view: { id: 'V0', ...(args.view as object) } };
    },
  };

  const server = createServer((request, response) => {
    void (async () => {
      const method = (request.url ?? '').replace(/^\//, '').split('?')[0] ?? '';
      const header = request.headers.authorization ?? '';
      const auth =
        header === `Bearer ${FAKE_BOT_TOKEN}`
          ? 'bot'
          : header === `Bearer ${FAKE_APP_TOKEN}`
            ? 'app'
            : header === ''
              ? 'none'
              : 'invalid';
      const args: Record<string, unknown> = {};
      for (const [name, value] of new URLSearchParams(await read(request)))
        args[name] = maybeJson(value);
      fake.calls.push({ method, auth, args });

      const fault = fake.faults.find((item) => item.method === method && (item.times ?? 1) > 0);
      if (fault) {
        fault.times = (fault.times ?? 1) - 1;
        if (fault.drop) {
          if (fault.afterDone) METHODS[method]?.(args);
          request.socket.destroy();
          return;
        }
        if (fault.status !== undefined) {
          response.writeHead(fault.status, {
            'content-type': 'application/json',
            ...(fault.retryAfterSec !== undefined
              ? { 'retry-after': String(fault.retryAfterSec) }
              : {}),
          });
          response.end(JSON.stringify({ ok: false, error: 'ratelimited' }));
          return;
        }
        if (fault.delayMs === undefined)
          return answer(response, { ok: false, error: fault.error ?? 'fatal_error' });
        await new Promise((resolve) => setTimeout(resolve, fault.delayMs));
      }
      if (request.method !== 'POST') return answer(response, { ok: false, error: 'bad_method' });
      const handler = METHODS[method];
      if (!handler) return answer(response, { ok: false, error: 'unknown_method' });
      const wanted = method === 'apps.connections.open' ? 'app' : 'bot';
      if (auth === 'none') return answer(response, { ok: false, error: 'not_authed' });
      if (auth === 'invalid') return answer(response, { ok: false, error: 'invalid_auth' });
      if (auth !== wanted) return answer(response, { ok: false, error: 'not_allowed_token_type' });
      if (method === 'chat.postMessage' && fake.hold !== null) await fake.hold;
      answer(response, handler(args), auth);
    })();
  });

  const wss = new WebSocketServer({ server, path: '/link/' });
  wss.on('connection', (socket) => {
    sockets.add(socket);
    everOpened += 1;
    socket.on('close', () => sockets.delete(socket));
    socket.on('message', (data) => {
      const message = JSON.parse(String(data)) as { envelope_id?: string };
      if (typeof message.envelope_id === 'string')
        fake.acks.push({
          envelopeId: message.envelope_id,
          afterMs: Date.now() - (sentAt.get(message.envelope_id) ?? Date.now()),
        });
    });
    socket.send(
      JSON.stringify({
        type: 'hello',
        connection_info: { app_id: 'A0UYDURMA' },
        num_connections: sockets.size,
        debug_info: { host: 'fake', approximate_connection_time: 3600 },
      }),
    );
    if (fake.kick !== null)
      socket.send(
        JSON.stringify({ type: 'disconnect', reason: fake.kick, debug_info: { host: 'fake' } }),
      );
    for (const waiter of waiters.splice(0)) waiter();
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  fake.apiBase = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return fake;
}
