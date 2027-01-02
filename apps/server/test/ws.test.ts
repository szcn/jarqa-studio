import { describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { ApiError, EVENTS_WS_PATH, ServerMessage } from '@studio/contracts';
import type { FastifyInstance } from 'fastify';
import { listen, onCleanup, startApp, waitFor } from './helpers.ts';

interface Client {
  socket: WebSocket;
  messages: ServerMessage[];
  closed: Promise<number>;
  next(count: number): Promise<ServerMessage[]>;
}

/** Connects and validates every server frame against the contract. */
function connect(port: number, query = '', headers: Record<string, string> = {}): Promise<Client> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(`ws://127.0.0.1:${port}${EVENTS_WS_PATH}${query}`, { headers });
    onCleanup(() => socket.terminate());
    const messages: ServerMessage[] = [];
    socket.on('message', (data) => messages.push(ServerMessage.parse(JSON.parse(String(data)))));
    const closed = new Promise<number>((res) => socket.once('close', (code) => res(code)));
    socket.once('error', reject);
    socket.once('open', () =>
      resolve({
        socket,
        messages,
        closed,
        next: async (count) => {
          await waitFor(() => messages.length >= count);
          return messages;
        },
      }),
    );
  });
}

/** Resolves with the HTTP status and body of a refused upgrade. */
function connectExpectingRefusal(port: number, query: string, headers: Record<string, string>) {
  return new Promise<{ status: number; body: string }>((resolve, reject) => {
    const socket = new WebSocket(`ws://127.0.0.1:${port}${EVENTS_WS_PATH}${query}`, { headers });
    socket.once('open', () => {
      socket.terminate();
      reject(new Error('upgrade unexpectedly succeeded'));
    });
    socket.once('unexpected-response', (_req, res) => {
      let body = '';
      res.on('data', (chunk: Buffer) => (body += chunk.toString()));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
    });
    socket.once('error', () => {});
  });
}

async function started(
  options: Parameters<typeof startApp>[0] = {},
): Promise<{ app: FastifyInstance; port: number }> {
  const { app } = await startApp(options);
  const port = await listen(app);
  return { app, port };
}

/** Publishes one ordinary event. */
function tick(app: FastifyInstance): void {
  app.studio.bus.publish({ type: 'draft.updated', payload: { draftId: 'tick', deleted: false } });
}

function sequences(messages: ServerMessage[]): number[] {
  return messages.flatMap((m) => (m.kind === 'event' ? [m.event.sequence] : []));
}

/**
 * The server's own subscribers: the run snapshot recorder (FAZ 6), the Jira run linker (FAZ 7),
 * the review's reviewer-run watcher (FAZ 8 §12), the graph scheduler's task run watcher
 * (FAZ 8, K-265), the Workspace Agent (FAZ 8 E, K-256) and Slack's thread follower (K-438).
 * Gone after close.
 */
const INTERNAL = 6;

describe('event stream WebSocket', () => {
  it('sends hello first, then live events', async () => {
    const { app, port } = await started();
    // system.server.started was published at boot.
    expect(app.studio.bus.lastSequence).toBe(1);

    const client = await connect(port);
    const [hello] = await client.next(1);
    expect(hello).toMatchObject({
      kind: 'hello',
      bootId: app.studio.bootId,
      lastSequence: 1,
      resyncRequired: false,
    });

    const put = await fetch(`http://127.0.0.1:${port}/api/drafts/live`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'hi' }),
    });
    expect(put.status).toBe(200);
    await fetch(`http://127.0.0.1:${port}/api/preferences/app/theme`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ value: 'dark' }),
    });

    const messages = await client.next(3);
    expect(messages[1]).toMatchObject({
      kind: 'event',
      event: { type: 'draft.updated', sequence: 2, payload: { draftId: 'live', deleted: false } },
    });
    expect(messages[2]).toMatchObject({
      kind: 'event',
      event: { type: 'preferences.updated', sequence: 3, payload: { scope: 'app', key: 'theme' } },
    });
  });

  it('emits system.server.started at boot and replays it for resumeFrom=0', async () => {
    const { port } = await started();
    const client = await connect(port, '?resumeFrom=0');
    const messages = await client.next(2);
    expect(messages[0]).toMatchObject({ kind: 'hello', lastSequence: 1, resyncRequired: false });
    expect(messages[1]).toMatchObject({
      kind: 'event',
      event: { type: 'system.server.started', sequence: 1 },
    });
  });

  it('replays missed events after resumeFrom, in order, then continues live without gaps or duplicates', async () => {
    const { app, port } = await started();
    for (let i = 0; i < 5; i++) tick(app); // seq 2..6

    const client = await connect(port, '?resumeFrom=3');
    const first = await client.next(4);
    expect(first[0]).toMatchObject({ kind: 'hello', lastSequence: 6, resyncRequired: false });
    expect(sequences(first)).toEqual([4, 5, 6]);

    tick(app);
    expect(sequences(await client.next(5))).toEqual([4, 5, 6, 7]);
  });

  it('sends nothing but hello when the client is already up to date', async () => {
    const { app, port } = await started();
    const client = await connect(port, '?resumeFrom=1');
    const [hello] = await client.next(1);
    expect(hello).toMatchObject({ lastSequence: 1, resyncRequired: false });
    tick(app);
    expect(sequences(await client.next(2))).toEqual([2]);
  });

  it('replays from the persistent log when the memory buffer no longer covers resumeFrom', async () => {
    const { app, port } = await started({ eventBufferSize: 3 });
    for (let i = 0; i < 9; i++) tick(app); // seq 2..10, memory holds 8..10

    const behind = await connect(port, '?resumeFrom=2');
    const messages = await behind.next(9);
    expect(messages[0]).toMatchObject({ kind: 'hello', lastSequence: 10, resyncRequired: false });
    expect(sequences(messages)).toEqual([3, 4, 5, 6, 7, 8, 9, 10]);

    tick(app);
    expect(sequences(await behind.next(10))).toEqual([3, 4, 5, 6, 7, 8, 9, 10, 11]);
  });

  it('requires a resync when the client is further behind than the log replay limit', async () => {
    const { app, port } = await started({ eventBufferSize: 3, maxEventLogReplay: 4 });
    for (let i = 0; i < 9; i++) tick(app); // seq 2..10

    const gap = await connect(port, '?resumeFrom=2');
    const [hello] = await gap.next(1);
    expect(hello).toMatchObject({ kind: 'hello', lastSequence: 10, resyncRequired: true });
    // No stale replay; live events still flow.
    tick(app);
    expect(sequences(await gap.next(2))).toEqual([11]);

    const edge = await connect(port, '?resumeFrom=7');
    const edgeMessages = await edge.next(5);
    expect(edgeMessages[0]).toMatchObject({ resyncRequired: false });
    expect(sequences(edgeMessages)).toEqual([8, 9, 10, 11]);
  });

  it('requires a resync when resumeFrom is ahead of the log; a different bootId alone does not', async () => {
    const { port } = await started();
    const ahead = await connect(port, '?resumeFrom=500');
    expect((await ahead.next(1))[0]).toMatchObject({ resyncRequired: true, lastSequence: 1 });

    const otherBoot = await connect(port, '?resumeFrom=0&bootId=some-previous-boot');
    const replayed = await otherBoot.next(2);
    expect(replayed[0]).toMatchObject({ resyncRequired: false });
    expect(sequences(replayed)).toEqual([1]);
  });

  it('keeps the sequence across a restart and replays what the client missed meanwhile', async () => {
    const first = await startApp();
    const port1 = await listen(first.app);
    tick(first.app); // seq 2
    const before = await connect(port1);
    const [hello1] = await before.next(1);
    tick(first.app); // seq 3, seen live
    await before.next(2);
    await first.app.close();
    expect(await before.closed).toBeGreaterThan(0);

    const second = await startApp({ dataDir: first.dataDir });
    const port2 = await listen(second.app); // system.server.started is seq 4
    tick(second.app); // seq 5
    const after = await connect(port2, '?resumeFrom=3');
    const messages = await after.next(3);
    const hello2 = messages[0];
    if (hello1?.kind !== 'hello' || hello2?.kind !== 'hello') throw new Error('expected hello');
    expect(hello2.bootId).not.toBe(hello1.bootId);
    expect(hello2.lastSequence).toBe(5);
    expect(hello2.resyncRequired).toBe(false);
    expect(sequences(messages)).toEqual([4, 5]);
  });

  it('sends heartbeats as transport frames: unsequenced and never replayed', async () => {
    const { app, port } = await started({ heartbeatIntervalMs: 20 });
    const client = await connect(port);
    const messages = await client.next(3);
    expect(messages.slice(1).every((m) => m.kind === 'heartbeat')).toBe(true);
    expect(Object.keys(messages[1] ?? {}).sort()).toEqual(['kind', 'serverTime']);
    // Heartbeats consume no sequence numbers and leave the replay buffer alone.
    expect(app.studio.bus.lastSequence).toBe(1);
    expect(app.studio.bus.bufferedCount).toBe(1);

    const late = await connect(port, '?resumeFrom=0');
    const replayed = await late.next(2);
    expect(replayed[1]).toMatchObject({ kind: 'event', event: { sequence: 1 } });
  });

  it('caps concurrent connections and frees the slot when a client leaves', async () => {
    const { app, port } = await started({ maxEventClients: 2 });
    const a = await connect(port);
    const b = await connect(port);
    await a.next(1);
    await b.next(1);

    const refused = await connectExpectingRefusal(port, '', {});
    expect(refused.status).toBe(503);
    expect(ApiError.parse(JSON.parse(refused.body)).error.code).toBe('not_ready');
    // The limit is about streams only; plain HTTP is unaffected.
    expect((await fetch(`http://127.0.0.1:${port}/api/health`)).status).toBe(200);

    a.socket.close();
    await a.closed;
    await waitFor(() => app.studio.bus.subscriberCount === INTERNAL + 1);
    const c = await connect(port);
    expect((await c.next(1))[0]?.kind).toBe('hello');
  });

  it('tolerates ping and garbage from the client without replying or disconnecting', async () => {
    const { app, port } = await started();
    const client = await connect(port);
    await client.next(1);
    client.socket.send(JSON.stringify({ kind: 'ping' }));
    client.socket.send('not json');
    client.socket.send(JSON.stringify({ kind: 'subscribe', everything: true }));
    client.socket.send(Buffer.from([0, 1, 2]));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(client.messages).toHaveLength(1);
    expect(client.socket.readyState).toBe(WebSocket.OPEN);

    tick(app);
    expect(sequences(await client.next(2))).toEqual([2]);
  });

  it('fans out to several clients and unsubscribes them on disconnect', async () => {
    const { app, port } = await started();
    const a = await connect(port);
    const b = await connect(port);
    await a.next(1);
    await b.next(1);
    expect(app.studio.bus.subscriberCount).toBe(INTERNAL + 2);

    tick(app);
    expect(sequences(await a.next(2))).toEqual([2]);
    expect(sequences(await b.next(2))).toEqual([2]);

    a.socket.close();
    await a.closed;
    await waitFor(() => app.studio.bus.subscriberCount === INTERNAL + 1);
  });

  it('accepts upgrades only from its own origin, configured origins and non-browser clients', async () => {
    const { app, port } = await started({ config: { allowedOrigins: ['http://127.0.0.1:8900'] } });
    const refusedHeaders: Array<Record<string, string>> = [
      { origin: 'http://evil.example' },
      { origin: 'https://127.0.0.1:8901' },
      { origin: 'null' },
      // Another local app (for example the application under test) is a foreign origin.
      { origin: 'http://localhost:3000' },
      { origin: `http://127.0.0.1:${port + 1}` },
      { origin: 'http://localhost:8900' },
      // A browser request that somehow lacks Origin.
      { 'sec-fetch-site': 'cross-site' },
    ];
    for (const headers of refusedHeaders) {
      const refused = await connectExpectingRefusal(port, '', headers);
      expect(refused.status).toBe(403);
      const error = ApiError.parse(JSON.parse(refused.body)).error;
      expect(error).toMatchObject({ code: 'forbidden', message: 'Origin not allowed' });
    }
    expect(app.studio.bus.subscriberCount).toBe(INTERNAL);

    const acceptedHeaders: Array<Record<string, string>> = [
      { origin: `http://127.0.0.1:${port}` },
      { origin: `http://localhost:${port}` },
      { origin: 'http://127.0.0.1:8900' },
      {},
    ];
    for (const headers of acceptedHeaders) {
      const client = await connect(port, '', headers);
      expect((await client.next(1))[0]?.kind).toBe('hello');
    }
  });

  it('rejects an invalid resumeFrom before upgrading', async () => {
    const { port } = await started();
    for (const query of ['?resumeFrom=abc', '?resumeFrom=-1', '?resumeFrom=1.5']) {
      const refused = await connectExpectingRefusal(port, query, {});
      expect(refused.status).toBe(400);
      expect(ApiError.parse(JSON.parse(refused.body)).error.code).toBe('validation_failed');
    }
  });

  it('answers a plain HTTP GET on the socket path with a contract error', async () => {
    const { app } = await startApp();
    const res = await app.inject({ method: 'GET', url: EVENTS_WS_PATH });
    expect(res.statusCode).toBe(426);
    expect(ApiError.parse(res.json()).error.code).toBe('bad_request');
  });
});

describe('graceful close', () => {
  it('closes WebSocket clients, closes the database and frees the port', async () => {
    const { app } = await startApp({ heartbeatIntervalMs: 10 });
    const port = await listen(app);
    const client = await connect(port);
    await client.next(2);

    await app.close();
    expect(await client.closed).toBeGreaterThan(0);
    expect(app.studio.closing).toBe(true);
    expect(app.studio.database.sqlite.open).toBe(false);

    expect(app.studio.bus.subscriberCount).toBe(0);

    await expect(fetch(`http://127.0.0.1:${port}/api/health`)).rejects.toThrow();
    // Closing twice is harmless.
    await app.close();
  });

  it('releases the database so the same data dir can be reopened immediately', async () => {
    const first = await startApp();
    await first.app.inject({ method: 'PUT', url: '/api/drafts/a', payload: { text: 'x' } });
    await first.app.close();
    const second = await startApp({ dataDir: first.dataDir });
    expect((await second.app.inject({ method: 'GET', url: '/api/ready' })).statusCode).toBe(200);
  });

  it('fails cleanly, leaving no open handle, when the schema cannot be migrated', async () => {
    const { tempDir } = await import('./helpers.ts');
    const { writeFileSync, mkdirSync } = await import('node:fs');
    const path = await import('node:path');
    const migrations = path.join(tempDir(), 'm');
    mkdirSync(migrations);
    writeFileSync(path.join(migrations, '0001_bad.sql'), 'CREATE TABLE (;');
    await expect(startApp({ migrationsDir: migrations })).rejects.toThrow(/0001_bad failed/);
  });
});
