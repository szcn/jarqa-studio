import { describe, expect, it } from 'vitest';
import { CancelResponse, DELTA_FLUSH_INTERVAL_MS } from '@studio/contracts';
import type { ExecutionEvent } from '@studio/contracts';
import type { FastifyInstance } from 'fastify';
import { chat, connect, getMessage, idle, rid, textOf } from './chat-helpers.ts';
import type { Client } from './chat-helpers.ts';
import { stall } from './fake-provider.ts';
import type { ScriptedProvider, Script } from './fake-provider.ts';
import { listen, waitFor } from './helpers.ts';

async function streaming(options: Parameters<typeof chat>[0] = {}): Promise<{
  app: FastifyInstance;
  provider: ScriptedProvider;
  events: ExecutionEvent[];
  port: number;
  client: Client;
}> {
  const { app, provider, events } = await chat(options);
  const port = await listen(app);
  const client = await connect(port);
  await waitFor(() => client.messages.length >= 1);
  return { app, provider, events, port, client };
}

async function start(
  port: number,
  text: string,
): Promise<{ conversationId: string; messageId: string }> {
  const res = await fetch(`http://127.0.0.1:${port}/api/conversations`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text, clientRequestId: rid() }),
  });
  expect(res.status).toBe(202);
  const body = (await res.json()) as {
    conversation: { id: string };
    assistantMessage: { id: string };
  };
  return { conversationId: body.conversation.id, messageId: body.assistantMessage.id };
}

const received = (client: Client): string =>
  client
    .deltas()
    .map((d) => d.text)
    .join('');

/**
 * Script that emits one part at a time and waits until the client has received everything so
 * far before emitting the next: every part travels in its own delta frame, deterministically.
 */
function paced(parts: string[], client: Client): Script {
  return async function* () {
    yield { type: 'session', sessionId: 'p1', mode: 'new' };
    let sent = '';
    for (const part of parts) {
      yield { type: 'text', text: part };
      sent += part;
      const expected = sent;
      await waitFor(() => received(client).length >= expected.length);
    }
    yield { type: 'done', stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 } };
  };
}

function eventTypes(client: Client, conversationId: string): string[] {
  return client
    .events()
    .filter((e) => e.sessionId === conversationId)
    .map((e) => e.type);
}

function expectContiguous(client: Client, messageId: string): void {
  let offset = 0;
  for (const frame of client.deltas(messageId)) {
    expect(frame.offset).toBe(offset);
    expect(frame.partIndex).toBe(0);
    expect(frame.text.length).toBeGreaterThan(0);
    offset += frame.text.length;
  }
}

describe('stream deltas over the WebSocket', () => {
  it('sends contiguous, unsequenced delta frames between message.started and message.completed', async () => {
    const { app, provider, client, port } = await streaming();
    const parts = ['Merhaba, ', 'bu bir ', 'akış.'];
    provider.script = paced(parts, client);
    const { conversationId, messageId } = await start(port, 'soru');
    await idle(app, conversationId);
    await waitFor(() => eventTypes(client, conversationId).includes('message.completed'));

    const deltas = client.deltas();
    expect(deltas.map((d) => d.text)).toEqual(parts);
    expect(deltas.map((d) => d.offset)).toEqual([0, 9, 16]);
    for (const frame of deltas) {
      expect(frame).toMatchObject({ kind: 'delta', conversationId, messageId, partIndex: 0 });
      expect(Object.keys(frame).sort()).toEqual([
        'conversationId',
        'kind',
        'messageId',
        'offset',
        'partIndex',
        'text',
      ]);
    }
    expect(client.raw.filter((r) => r.includes('"delta"')).join('')).not.toContain('sequence');
    expectContiguous(client, messageId);

    const final = await getMessage(app, conversationId, messageId);
    expect(received(client)).toBe(textOf(final));
    expect(textOf(final)).toBe(parts.join(''));

    // Frame order on the wire: started, the deltas, completed.
    const order = client.messages.flatMap((m) =>
      m.kind === 'delta'
        ? ['delta']
        : m.kind === 'event' && m.event.sessionId === conversationId
          ? [m.event.type]
          : [],
    );
    expect(order).toEqual([
      'conversation.created',
      'message.created',
      'message.started',
      'delta',
      'delta',
      'delta',
      'message.completed',
    ]);
    // Deltas do not consume sequence numbers: the events around them are gapless.
    const sequences = client.events().map((e) => e.sequence);
    expect(sequences).toEqual(sequences.map((_, i) => sequences[0]! + i));
  });

  it('replays message.started and message.completed on reconnect, but never deltas', async () => {
    const { app, provider, client, port } = await streaming();
    provider.script = paced(['bir ', 'iki ', 'üç'], client);
    const { conversationId, messageId } = await start(port, 'soru');
    await idle(app, conversationId);
    await waitFor(() => eventTypes(client, conversationId).includes('message.completed'));
    expect(client.deltas()).toHaveLength(3);

    const late = await connect(port, '?resumeFrom=0');
    await waitFor(() => late.events().length >= app.studio.bus.lastSequence);
    expect(late.messages[0]).toMatchObject({ kind: 'hello', resyncRequired: false });
    expect(eventTypes(late, conversationId)).toEqual([
      'conversation.created',
      'message.created',
      'message.started',
      'message.completed',
    ]);
    // A later event arrives after everything that could have been replayed.
    app.studio.bus.publish({ type: 'draft.updated', payload: { draftId: 'tick', deleted: false } });
    await waitFor(() => late.events().at(-1)?.type === 'draft.updated');
    expect(late.deltas()).toEqual([]);
    expect(late.messages.every((m) => m.kind === 'hello' || m.kind === 'event')).toBe(true);
    // The text is still available where the contract says: over REST.
    expect(textOf(await getMessage(app, conversationId, messageId))).toBe('bir iki üç');
  });

  it('keeps offsets in UTF-16 code units for emoji, Turkish letters and a split surrogate pair', async () => {
    const { app, provider, client, port } = await streaming();
    const rocket = '🚀';
    expect(rocket).toHaveLength(2);
    const parts = [
      'İstanbul’da ğüşiöç ÇĞÜŞİÖ ',
      '😀 emoji 👨‍👩‍👧 ',
      rocket[0]!, // high surrogate alone
      `${rocket[1]!} son`, // low surrogate starts the next chunk
      ' ıİ',
    ];
    provider.script = paced(parts, client);
    const { conversationId, messageId } = await start(port, 'soru');
    await idle(app, conversationId);
    await waitFor(() => eventTypes(client, conversationId).includes('message.completed'));

    const deltas = client.deltas();
    expect(deltas.map((d) => d.text)).toEqual(parts);
    let length = 0;
    for (const [i, frame] of deltas.entries()) {
      expect(frame.offset).toBe(length);
      length += parts[i]!.length;
    }
    const full = parts.join('');
    expect(received(client)).toBe(full);
    expect(full.isWellFormed()).toBe(true);
    expect(full).toContain(rocket);

    const final = await getMessage(app, conversationId, messageId);
    expect(textOf(final)).toBe(full);
    expect(textOf(final)).toHaveLength(length);
    const stored = app.studio.database.sqlite
      .prepare('SELECT parts_json FROM messages WHERE id = ?')
      .get(messageId) as { parts_json: string };
    expect(JSON.parse(stored.parts_json)).toEqual([{ type: 'text', text: full }]);
  });

  it('serves a consistent live text over REST while a surrogate pair is half delivered', async () => {
    const { app, provider, client, port } = await streaming();
    const rocket = '🚀';
    provider.script = stall(['önce ', rocket[0]!]);
    const { conversationId, messageId } = await start(port, 'soru');
    await waitFor(() => received(client).length === 6);

    const res = await fetch(
      `http://127.0.0.1:${port}/api/conversations/${conversationId}/messages/${messageId}`,
    );
    expect(res.status).toBe(200);
    const live = (await res.json()) as { parts: Array<{ text: string }>; status: string };
    expect(live.status).toBe('streaming');
    // Same length as the offsets the client has seen, so the next delta still lines up.
    expect(live.parts[0]!.text).toHaveLength(6);
    expect(live.parts[0]!.text).toBe(`önce ${rocket[0]!}`);
    await fetch(`http://127.0.0.1:${port}/api/conversations/${conversationId}/cancel`, {
      method: 'POST',
    });
    await idle(app, conversationId);
  });

  it('batches chunks that arrive faster than the flush interval', async () => {
    const { app, provider, client, port } = await streaming();
    const chunks = 400;
    provider.script = async function* () {
      for (let i = 0; i < chunks; i += 1) yield { type: 'text', text: String(i % 10) };
      yield { type: 'done', stopReason: 'end_turn', usage: null };
    };
    const { conversationId, messageId } = await start(port, 'soru');
    await idle(app, conversationId);
    await waitFor(() => eventTypes(client, conversationId).includes('message.completed'));

    const deltas = client.deltas(messageId);
    expect(deltas.length).toBeGreaterThanOrEqual(1);
    expect(deltas.length).toBeLessThan(chunks / 10);
    expectContiguous(client, messageId);
    expect(received(client)).toHaveLength(chunks);
    expect(received(client)).toBe(textOf(await getMessage(app, conversationId, messageId)));
  });

  it('flushes on a timer while the provider is slow, without waiting for the end', async () => {
    const { app, provider, client, port } = await streaming();
    provider.script = stall(['ilk parça']);
    const started = Date.now();
    const { conversationId } = await start(port, 'soru');
    await waitFor(() => received(client) === 'ilk parça');
    // Generous bound: the point is that it arrives while the answer is still running.
    expect(Date.now() - started).toBeLessThan(DELTA_FLUSH_INTERVAL_MS * 40);
    expect(app.studio.engine.activeCount).toBe(1);
    await fetch(`http://127.0.0.1:${port}/api/conversations/${conversationId}/cancel`, {
      method: 'POST',
    });
  });

  it('delivers every character generated before a cancel: stored text equals the deltas', async () => {
    const { app, provider, client, port } = await streaming();
    let emitted = '';
    provider.script = async function* (input) {
      yield { type: 'session', sessionId: 'c1', mode: 'new' };
      for (let i = 0; !input.signal.aborted; i += 1) {
        const text = `parça-${i} `;
        emitted += text;
        yield { type: 'text', text };
        await new Promise((resolve) => setTimeout(resolve, 2));
      }
    };
    const { conversationId, messageId } = await start(port, 'soru');
    await waitFor(() => client.deltas(messageId).length >= 2);

    const res = await fetch(`http://127.0.0.1:${port}/api/conversations/${conversationId}/cancel`, {
      method: 'POST',
    });
    expect(CancelResponse.parse(await res.json()).cancelled).toBe(true);
    await waitFor(() => eventTypes(client, conversationId).includes('message.cancelled'));

    const final = await getMessage(app, conversationId, messageId);
    expect(final.status).toBe('cancelled');
    expect(textOf(final).length).toBeGreaterThan(0);
    expect(received(client)).toBe(textOf(final));
    expect(emitted.startsWith(textOf(final))).toBe(true);
    expectContiguous(client, messageId);
    // Nothing follows the terminal event for this message.
    const last = client.messages.findLastIndex((m) => m.kind === 'delta');
    const end = client.messages.findIndex(
      (m) => m.kind === 'event' && m.event.type === 'message.cancelled',
    );
    expect(last).toBeLessThan(end);
    await waitFor(() => provider.running === 0);
  });

  it('keeps the deltas of two concurrent answers apart', async () => {
    const { app, provider, client, port } = await streaming();
    provider.chunkDelayMs = 3;
    const [a, b] = await Promise.all([start(port, 'A'.repeat(40)), start(port, 'B'.repeat(40))]);
    await idle(app, a.conversationId);
    await idle(app, b.conversationId);
    await waitFor(() => client.events().filter((e) => e.type === 'message.completed').length === 2);
    for (const turn of [a, b]) {
      expectContiguous(client, turn.messageId);
      const text = client
        .deltas(turn.messageId)
        .map((d) => d.text)
        .join('');
      expect(text).toBe(textOf(await getMessage(app, turn.conversationId, turn.messageId)));
      expect(
        client.deltas(turn.messageId).every((d) => d.conversationId === turn.conversationId),
      ).toBe(true);
    }
    expect(
      client
        .deltas(a.messageId)
        .map((d) => d.text)
        .join(''),
    ).toBe(`yanıt: ${'A'.repeat(40)}`);
  });

  it('sends every delta to every connected client', async () => {
    const { app, provider, client, port } = await streaming();
    const second = await connect(port);
    await waitFor(() => second.messages.length >= 1);
    provider.script = paced(['x', 'y', 'z'], client);
    const { conversationId } = await start(port, 'soru');
    await idle(app, conversationId);
    await waitFor(() => eventTypes(second, conversationId).includes('message.completed'));
    expect(second.deltas()).toEqual(client.deltas());
  });
});
