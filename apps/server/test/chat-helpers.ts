import { randomUUID } from 'node:crypto';
import { expect } from 'vitest';
import WebSocket from 'ws';
import {
  ApiError,
  ConversationDetail,
  EVENTS_WS_PATH,
  Message,
  messageText,
  SendAccepted,
  ServerMessage,
} from '@studio/contracts';
import type { ExecutionEvent, ExecutionEventOf, ExecutionEventType } from '@studio/contracts';
import type { FastifyInstance } from 'fastify';
import { ScriptedProvider } from './fake-provider.ts';
import { onCleanup, startApp, waitFor } from './helpers.ts';

export type Injected = Awaited<ReturnType<FastifyInstance['inject']>>;
export type StartOptions = NonNullable<Parameters<typeof startApp>[0]>;

export interface Chat {
  app: FastifyInstance;
  provider: ScriptedProvider;
  /** Every event published since the app was built (including the boot events). */
  events: ExecutionEvent[];
  dataDir: string;
}

/** An app whose only model runtime is a scripted provider; events are collected from boot. */
export async function chat(
  options: StartOptions & { provider?: ScriptedProvider } = {},
): Promise<Chat> {
  const { provider = new ScriptedProvider(), ...rest } = options;
  const { app, dataDir } = await startApp({ providers: [provider], ...rest });
  const events: ExecutionEvent[] = [];
  app.studio.bus.subscribe((e) => events.push(e));
  return { app, provider, events, dataDir };
}

/** A fresh, valid clientRequestId. */
export const rid = (): string => randomUUID();

export function post(app: FastifyInstance, url: string, payload?: object): Promise<Injected> {
  return app.inject({ method: 'POST', url, ...(payload !== undefined ? { payload } : {}) });
}

export function expectApiError(res: Injected, status: number, code: string) {
  expect(res.statusCode, res.body).toBe(status);
  const body = ApiError.parse(res.json());
  expect(body.error.code).toBe(code);
  return body.error;
}

export function accepted(res: Injected): SendAccepted {
  expect(res.statusCode, res.body).toBe(202);
  return SendAccepted.parse(res.json());
}

export async function create(
  app: FastifyInstance,
  text: string,
  extra: Record<string, unknown> = {},
): Promise<SendAccepted> {
  return accepted(
    await post(app, '/api/conversations', { text, clientRequestId: rid(), ...extra }),
  );
}

export async function send(
  app: FastifyInstance,
  conversationId: string,
  text: string,
  extra: Record<string, unknown> = {},
): Promise<SendAccepted> {
  return accepted(
    await post(app, `/api/conversations/${conversationId}/messages`, {
      text,
      clientRequestId: rid(),
      ...extra,
    }),
  );
}

/** Waits until the conversation has no running answer and the engine has let go of it. */
export async function idle(app: FastifyInstance, conversationId: string): Promise<void> {
  await waitFor(
    () =>
      app.studio.stores.conversations.getConversation(conversationId)?.conversation
        .activeMessageId === null,
    // An answer may start real processes (and have them checked): under load that takes longer.
    10_000,
  );
}

/** Create + wait for the answer. */
export async function createDone(
  app: FastifyInstance,
  text: string,
  extra: Record<string, unknown> = {},
): Promise<SendAccepted> {
  const result = await create(app, text, extra);
  await idle(app, result.conversation.id);
  return result;
}

export async function sendDone(
  app: FastifyInstance,
  conversationId: string,
  text: string,
  extra: Record<string, unknown> = {},
): Promise<SendAccepted> {
  const result = await send(app, conversationId, text, extra);
  await idle(app, conversationId);
  return result;
}

export async function detail(
  app: FastifyInstance,
  conversationId: string,
  query = '',
): Promise<ConversationDetail> {
  const res = await app.inject({
    method: 'GET',
    url: `/api/conversations/${conversationId}${query}`,
  });
  expect(res.statusCode, res.body).toBe(200);
  return ConversationDetail.parse(res.json());
}

export async function getMessage(
  app: FastifyInstance,
  conversationId: string,
  messageId: string,
): Promise<Message> {
  const res = await app.inject({
    method: 'GET',
    url: `/api/conversations/${conversationId}/messages/${messageId}`,
  });
  expect(res.statusCode, res.body).toBe(200);
  return Message.parse(res.json());
}

export const textOf = messageText;

export function ofType<T extends ExecutionEventType>(
  events: ExecutionEvent[],
  type: T,
): Array<ExecutionEventOf<T>> {
  return events.filter((e): e is ExecutionEventOf<T> => e.type === type);
}

/** Event types that belong to one conversation, in publication order. */
export function typesFor(events: ExecutionEvent[], conversationId: string): string[] {
  return events.filter((e) => e.sessionId === conversationId).map((e) => e.type);
}

export function count(app: FastifyInstance, table: string, where = '1 = 1'): number {
  return (
    app.studio.database.sqlite
      .prepare(`SELECT count(*) AS n FROM ${table} WHERE ${where}`)
      .get() as {
      n: number;
    }
  ).n;
}

/* ---- WebSocket ---- */

export interface Client {
  socket: WebSocket;
  /** Every frame, validated against the transport contract. */
  messages: ServerMessage[];
  /** The raw JSON text of every frame. */
  raw: string[];
  deltas(messageId?: string): Array<Extract<ServerMessage, { kind: 'delta' }>>;
  events(): ExecutionEvent[];
}

export function connect(port: number, query = ''): Promise<Client> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(`ws://127.0.0.1:${port}${EVENTS_WS_PATH}${query}`);
    onCleanup(() => socket.terminate());
    const messages: ServerMessage[] = [];
    const raw: string[] = [];
    socket.on('message', (data) => {
      raw.push(String(data));
      messages.push(ServerMessage.parse(JSON.parse(String(data))));
    });
    socket.once('error', reject);
    socket.once('open', () =>
      resolve({
        socket,
        messages,
        raw,
        deltas: (messageId) =>
          messages.flatMap((m) =>
            m.kind === 'delta' && (messageId === undefined || m.messageId === messageId) ? [m] : [],
          ),
        events: () => messages.flatMap((m) => (m.kind === 'event' ? [m.event] : [])),
      }),
    );
  });
}
