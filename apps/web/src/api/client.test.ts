import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { ApiClientError, createApiClient } from './client';

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const health = {
  status: 'ok',
  name: 'jarqa-studio',
  version: '0.1.0',
  bootId: 'boot-1',
  uptimeMs: 1200,
  time: '2026-12-19T00:00:00.000Z',
};

function clientWith(handler: (url: string, init?: RequestInit) => Response | Promise<Response>) {
  const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) =>
    handler(String(input), init),
  );
  return {
    client: createApiClient({ fetch: fetch as typeof globalThis.fetch, timeoutMs: 50 }),
    fetch,
  };
}

async function failureOf(promise: Promise<unknown>): Promise<ApiClientError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof ApiClientError) return error;
    throw error;
  }
  throw new Error('expected the request to fail');
}

describe('api client', () => {
  it('parses a valid health response with the contract schema', async () => {
    const { client, fetch } = clientWith(() => json(health));
    await expect(client.health()).resolves.toEqual(health);
    expect(fetch.mock.calls[0]?.[0]).toBe('/api/health');
  });

  it('rejects a 2xx body that does not match the contract', async () => {
    const { client } = clientWith(() => json({ ...health, status: 'fine' }));
    const error = await failureOf(client.health());
    expect(error.kind).toBe('invalid_response');
    expect(error.isUnreachable).toBe(false);
  });

  it('maps a contract ApiError body to code, requestId and details', async () => {
    const { client } = clientWith(() =>
      json(
        {
          error: {
            code: 'validation_failed',
            message: 'text too long',
            requestId: 'req-7',
            details: [{ path: 'text', message: 'max 20000' }],
          },
        },
        400,
      ),
    );
    const error = await failureOf(client.putDraft('new-conversation', 'x'));
    expect(error).toMatchObject({
      kind: 'api',
      status: 400,
      code: 'validation_failed',
      requestId: 'req-7',
    });
    expect(error.details).toEqual([{ path: 'text', message: 'max 20000' }]);
    expect(error.message).toBe('text too long');
  });

  it('treats a non-contract error body (dev proxy 502) as an unreachable server', async () => {
    const { client } = clientWith(() => new Response('Bad Gateway', { status: 502 }));
    const error = await failureOf(client.meta());
    expect(error).toMatchObject({ kind: 'http', status: 502 });
    expect(error.isUnreachable).toBe(true);
  });

  it('reports a network failure without leaking the fetch error type', async () => {
    const { client } = clientWith(() => {
      throw new TypeError('Failed to fetch');
    });
    const error = await failureOf(client.health());
    expect(error.kind).toBe('network');
    expect(error.isUnreachable).toBe(true);
  });

  it('aborts and reports a timeout when the server does not answer in time', async () => {
    const { client } = clientWith(
      (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () =>
            reject(new DOMException('aborted', 'AbortError')),
          );
        }),
    );
    const error = await failureOf(client.health());
    expect(error.kind).toBe('timeout');
  });

  it('ends a request the caller gave up on, and does not call that a timeout', async () => {
    let seen: AbortSignal | undefined;
    const { client } = clientWith(
      (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          seen = init?.signal ?? undefined;
          init?.signal?.addEventListener('abort', () =>
            reject(new DOMException('aborted', 'AbortError')),
          );
        }),
    );
    const caller = new AbortController();
    const pending = failureOf(
      client.request(z.unknown(), '/api/test-runs/r1', { signal: caller.signal, timeoutMs: 5000 }),
    );
    caller.abort();
    const error = await pending;
    expect(seen?.aborted).toBe(true);
    expect(error.kind).toBe('network');

    // Given up before it started: the request is ended at once.
    const early = await failureOf(
      client.request(z.unknown(), '/api/test-runs/r1', { signal: caller.signal }),
    );
    expect(early.kind).toBe('network');
  });

  it('reads an absent draft as empty text with a null timestamp, not as an error', async () => {
    const { client } = clientWith(() =>
      json({ id: 'new-conversation', text: '', updatedAt: null }),
    );
    await expect(client.getDraft('new-conversation')).resolves.toEqual({
      id: 'new-conversation',
      text: '',
      updatedAt: null,
    });
  });

  it('degrades an unknown error code from a newer server to a typed generic error', async () => {
    const { client } = clientWith(() =>
      json({ error: { code: 'quota_exceeded', message: 'Kota doldu', requestId: 'req-9' } }, 429),
    );
    const error = await failureOf(client.putDraft('new-conversation', 'metin'));
    expect(error).toMatchObject({
      kind: 'api',
      status: 429,
      code: 'unknown',
      serverCode: 'quota_exceeded',
      message: 'Kota doldu',
      requestId: 'req-9',
    });
  });

  it('knows the error codes added to the contract', async () => {
    for (const code of ['forbidden', 'unsupported_media_type'] as const) {
      const { client } = clientWith(() =>
        json({ error: { code, message: 'm', requestId: 'r' } }, 403),
      );
      expect((await failureOf(client.health())).code).toBe(code);
    }
  });

  it('marks writes as keepalive only when asked to outlive the page', async () => {
    const { client, fetch } = clientWith((url) =>
      url.includes('/drafts/')
        ? json({ id: 'new-conversation', text: 'a', updatedAt: '2026-12-19T00:00:00.000Z' })
        : json({ scope: 'app', key: 'k', value: 1, updatedAt: '2026-12-19T00:00:00.000Z' }),
    );
    await client.putDraft('new-conversation', 'a');
    await client.putDraft('new-conversation', 'a', { keepalive: true });
    await client.putPreference('app', 'k', 1, { keepalive: true });
    expect(fetch.mock.calls.map((call) => call[1]?.keepalive)).toEqual([false, true, true]);
  });

  it('sends preference writes as { value } JSON to the scoped key path', async () => {
    const { client, fetch } = clientWith(() =>
      json({
        scope: 'app',
        key: 'sidebar.collapsed',
        value: true,
        updatedAt: '2026-12-19T00:00:00.000Z',
      }),
    );
    await client.putPreference('app', 'sidebar.collapsed', true);
    const [url, init] = fetch.mock.calls[0] ?? [];
    expect(url).toBe('/api/preferences/app/sidebar.collapsed');
    expect(init?.method).toBe('PUT');
    expect(JSON.parse(String(init?.body))).toEqual({ value: true });
    expect(new Headers(init?.headers).get('content-type')).toBe('application/json');
  });

  it('accepts a not-ready readiness body delivered with a 503', async () => {
    const body = {
      status: 'not_ready',
      checks: { database: { ok: false, schemaVersion: null, detail: 'locked' } },
    };
    const { client } = clientWith(() => json(body, 503));
    await expect(client.ready()).resolves.toEqual(body);
  });

  it('still fails readiness when the 503 body is not a readiness document', async () => {
    const { client } = clientWith(() => new Response('', { status: 503 }));
    const error = await failureOf(client.ready());
    expect(error).toMatchObject({ kind: 'http', status: 503 });
  });
});

describe('api client: an answer that comes line by line (K-423)', () => {
  const LINES = 'application/x-ndjson; charset=utf-8';
  /** Answers whose body was ended before it was whole (the server's request is closed then). */
  let ended = 0;
  /** A body whose pieces arrive one after another; `open` leaves it hanging after the last. */
  const answer = (pieces: Uint8Array[], open = false) => {
    let i = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        const piece = pieces[i];
        i += 1;
        if (piece !== undefined) controller.enqueue(piece);
        else if (!open) controller.close();
        else return new Promise(() => {});
      },
      cancel() {
        ended += 1;
      },
    });
    return new Response(body, { headers: { 'content-type': LINES } });
  };
  const bytes = (text: string) => new TextEncoder().encode(text);
  const read = (client: ReturnType<typeof clientWith>['client'], seen: unknown[]) =>
    client.requestLines('/api/x', { method: 'POST' }, (value) => seen.push(value));

  it('gives each line as it arrives, however the bytes are cut', async () => {
    const whole = bytes('{"n":"ğüş"}\n{"n":2}\n\n{"n":3}');
    // Cut inside a letter of two bytes and inside a line.
    const pieces = [whole.slice(0, 7), whole.slice(7, 15), whole.slice(15)];
    const { client } = clientWith(() => answer(pieces));
    const seen: unknown[] = [];
    await expect(read(client, seen)).resolves.toBeUndefined();
    expect(seen).toEqual([{ n: 'ğüş' }, { n: 2 }, { n: 3 }]);
  });

  it('a server that answers with one JSON body: the body, and no line', async () => {
    const { client } = clientWith(() => json(health));
    const seen: unknown[] = [];
    await expect(read(client, seen)).resolves.toEqual(health);
    expect(seen).toEqual([]);
  });

  it('the deadline covers the body too: the request is ended; what had come was given', async () => {
    const { client } = clientWith(() => answer([bytes('{"n":1}\n')], true));
    const seen: unknown[] = [];
    ended = 0;
    expect((await failureOf(read(client, seen))).kind).toBe('timeout');
    expect(seen).toEqual([{ n: 1 }]);
    expect(ended).toBe(1);
  });

  it('a caller giving up ends the request, and that is no timeout; so does an unreadable line', async () => {
    const caller = new AbortController();
    const { client } = clientWith(() => answer([bytes('{"n":1}\n')], true));
    ended = 0;
    const cancelled = await failureOf(
      client.requestLines('/api/x', { signal: caller.signal, timeoutMs: 5000 }, () =>
        setTimeout(() => caller.abort(), 0),
      ),
    );
    expect(cancelled.kind).toBe('network');
    expect(ended).toBe(1);
    const odd = clientWith(() => answer([bytes('{"n":1}\n<html>\n')], true));
    expect((await failureOf(read(odd.client, []))).kind).toBe('invalid_response');
    expect(ended).toBe(2);
  });

  it('a refusal before the first line is the usual error', async () => {
    const { client } = clientWith(() =>
      json({ error: { code: 'validation_failed', message: 'kısa', requestId: 'r' } }, 400),
    );
    expect(await failureOf(read(client, []))).toMatchObject({ kind: 'api', status: 400 });
  });
});

describe('api client: conversations', () => {
  const NOW = '2026-12-19T08:00:00.000Z';
  const conversation = {
    id: 'c1',
    title: 'Sohbet',
    titleSource: 'auto',
    providerKind: 'claude-local',
    model: null,
    agentId: null,
    activeMessageId: null,
    messageCount: 2,
    createdAt: NOW,
    updatedAt: NOW,
    archivedAt: null,
  };
  const message = (id: string, role: 'user' | 'assistant', status = 'completed') => ({
    id,
    conversationId: 'c1',
    role,
    status,
    parts: [{ type: 'text', text: 'metin' }],
    replyTo: null,
    model: null,
    error: null,
    stopReason: null,
    usage: null,
    supersededAt: null,
    sessionMode: null,
    agentId: null,
    agentRunId: null,
    createdAt: NOW,
    completedAt: null,
  });
  const accepted = {
    conversation: { ...conversation, activeMessageId: 'a1' },
    userMessage: message('u1', 'user'),
    assistantMessage: message('a1', 'assistant', 'streaming'),
  };
  const stampedJson = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), {
      status,
      headers: {
        'content-type': 'application/json',
        'x-studio-sequence': '34',
        'x-studio-boot-id': 'boot-7',
      },
    });
  const sent = (fetch: ReturnType<typeof clientWith>['fetch'], index = 0) => {
    const [url, init] = fetch.mock.calls[index] ?? [];
    return {
      url,
      method: init?.method ?? 'GET',
      body: init?.body === undefined ? undefined : (JSON.parse(String(init.body)) as unknown),
    };
  };

  it('lists a page with archived, limit and cursor, and reads the watermark headers', async () => {
    const { client, fetch } = clientWith(() =>
      stampedJson({ items: [conversation], nextCursor: 'next' }),
    );
    const page = await client.listConversations({ archived: true, limit: 20, cursor: 'a b' });
    expect(sent(fetch).url).toBe('/api/conversations?archived=true&limit=20&cursor=a+b');
    expect(page.data).toEqual({ items: [conversation], nextCursor: 'next' });
    expect(page.watermark).toEqual({ sequence: 34, bootId: 'boot-7' });

    await client.listConversations();
    expect(sent(fetch, 1).url).toBe('/api/conversations');

    // K-450: search, scope, status, total, counts and row summaries; an empty search is not sent.
    await client.listConversations({
      q: 'İlan KLM-7222',
      scope: 'mine',
      status: 'waiting',
      includeTotal: true,
      includeCounts: true,
      include: 'summary',
      limit: 3,
    });
    expect(sent(fetch, 2).url).toBe(
      '/api/conversations?limit=3&q=%C4%B0lan+KLM-7222&scope=mine&status=waiting&includeTotal=1&includeCounts=1&include=summary',
    );
    await client.listConversations({
      q: '',
      includeTotal: false,
      includeCounts: false,
      scope: 'all',
    });
    expect(sent(fetch, 3).url).toBe('/api/conversations?scope=all');
  });

  it('answers a null watermark when the headers are missing or unreadable', async () => {
    const { client } = clientWith(() => json({ items: [], nextCursor: null }));
    expect((await client.listConversations()).watermark).toEqual({ sequence: null, bootId: null });
    const odd = clientWith(
      () =>
        new Response(JSON.stringify({ items: [], nextCursor: null }), {
          headers: { 'x-studio-sequence': 'abc', 'x-studio-boot-id': '' },
        }),
    );
    expect((await odd.client.listConversations()).watermark).toEqual({
      sequence: null,
      bootId: null,
    });
  });

  it('keeps plain request() callers working: data only', async () => {
    const { client } = clientWith(() => stampedJson(health));
    await expect(client.health()).resolves.toEqual(health);
  });

  it('creates a conversation and sends a message with the clientRequestId (202)', async () => {
    const { client, fetch } = clientWith(() => stampedJson(accepted, 202));
    const created = await client.createConversation({
      text: 'Merhaba',
      clientRequestId: 'request-0001',
      model: 'sonnet',
    });
    expect(created.data.assistantMessage.status).toBe('streaming');
    expect(sent(fetch)).toEqual({
      url: '/api/conversations',
      method: 'POST',
      body: { text: 'Merhaba', clientRequestId: 'request-0001', model: 'sonnet' },
    });

    await client.sendMessage('c 1', { text: 'İki', clientRequestId: 'request-0002' });
    expect(sent(fetch, 1)).toEqual({
      url: '/api/conversations/c%201/messages',
      method: 'POST',
      body: { text: 'İki', clientRequestId: 'request-0002' },
    });
  });

  it('reads a conversation, older messages and one message', async () => {
    const { client, fetch } = clientWith((url) => {
      if (url.includes('/messages/')) return stampedJson(message('a1', 'assistant', 'streaming'));
      if (url.includes('/messages')) return stampedJson({ items: [], hasMore: false });
      return stampedJson({ conversation, messages: [message('u1', 'user')], hasMore: true });
    });
    const detail = await client.getConversation('c1', { limit: 100 });
    expect(detail.data.hasMore).toBe(true);
    expect(detail.watermark.sequence).toBe(34);
    await client.listMessages('c1', { before: 'u1', limit: 50 });
    const streaming = await client.getMessage('c1', 'a1');
    expect(streaming.data.status).toBe('streaming');
    expect(fetch.mock.calls.map((call) => call[0])).toEqual([
      '/api/conversations/c1?limit=100',
      '/api/conversations/c1/messages?before=u1&limit=50',
      '/api/conversations/c1/messages/a1',
    ]);
  });

  it('patches, cancels, edits, retries and deletes on the contract paths', async () => {
    const { client, fetch } = clientWith((url, init) => {
      if (init?.method === 'DELETE') return new Response(null, { status: 204 });
      if (url.endsWith('/cancel')) return stampedJson({ conversation, cancelled: true });
      if (init?.method === 'PATCH') return stampedJson({ ...conversation, title: 'Yeni' });
      return stampedJson(accepted, 202);
    });
    expect((await client.updateConversation('c1', { title: 'Yeni' })).data.title).toBe('Yeni');
    expect((await client.cancelConversation('c1')).data.cancelled).toBe(true);
    await client.editMessage('c1', 'u1', { text: 'Düzeltme', clientRequestId: 'request-0003' });
    await client.retryMessage('c1', 'a1', { clientRequestId: 'request-0004' });
    await expect(client.deleteConversation('c1')).resolves.toBeUndefined();
    expect([0, 1, 2, 3, 4].map((index) => sent(fetch, index))).toEqual([
      { url: '/api/conversations/c1', method: 'PATCH', body: { title: 'Yeni' } },
      { url: '/api/conversations/c1/cancel', method: 'POST', body: undefined },
      {
        url: '/api/conversations/c1/messages/u1/edit',
        method: 'POST',
        body: { text: 'Düzeltme', clientRequestId: 'request-0003' },
      },
      {
        url: '/api/conversations/c1/messages/a1/retry',
        method: 'POST',
        body: { clientRequestId: 'request-0004' },
      },
      { url: '/api/conversations/c1', method: 'DELETE', body: undefined },
    ]);
  });

  it('rejects an accepted body that does not match the contract', async () => {
    const { client } = clientWith(() =>
      stampedJson({ ...accepted, assistantMessage: { id: 'a1' } }, 202),
    );
    const error = await failureOf(
      client.sendMessage('c1', { text: 'x', clientRequestId: 'request-0005' }),
    );
    expect(error.kind).toBe('invalid_response');
  });

  it('tells 409 conversation_busy and 503 provider_unavailable apart', async () => {
    const busy = clientWith(() =>
      json(
        { error: { code: 'conversation_busy', message: 'Yanıt sürüyor', requestId: 'r1' } },
        409,
      ),
    );
    const busyError = await failureOf(
      busy.client.sendMessage('c1', { text: 'x', clientRequestId: 'request-0006' }),
    );
    expect(busyError).toMatchObject({ kind: 'api', status: 409, code: 'conversation_busy' });
    expect(busyError.isConversationBusy).toBe(true);
    expect(busyError.isProviderUnavailable).toBe(false);
    expect(busyError.isUnreachable).toBe(false);

    const down = clientWith(() =>
      json(
        { error: { code: 'provider_unavailable', message: 'Giriş gerekli', requestId: 'r2' } },
        503,
      ),
    );
    const downError = await failureOf(
      down.client.createConversation({ text: 'x', clientRequestId: 'request-0007' }),
    );
    expect(downError).toMatchObject({ status: 503, code: 'provider_unavailable' });
    expect(downError.isProviderUnavailable).toBe(true);
    expect(downError.message).toBe('Giriş gerekli');
    // A contract 503 is the server speaking, not an unreachable server.
    expect(downError.isUnreachable).toBe(false);
    expect((await failureOf(down.client.deleteConversation('c1'))).isProviderUnavailable).toBe(
      true,
    );
  });

  it('gives sends their own deadline instead of the short read deadline', async () => {
    vi.useFakeTimers();
    try {
      const hang = (_url: string, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () =>
            reject(new DOMException('aborted', 'AbortError')),
          );
        });
      const fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) =>
        hang(String(input), init),
      );
      const client = createApiClient({
        fetch: fetch as typeof globalThis.fetch,
        timeoutMs: 50,
        sendTimeoutMs: 1000,
      });
      const outcomes: string[] = [];
      const watch = (name: string, promise: Promise<unknown>) =>
        void promise.catch((error: ApiClientError) => outcomes.push(`${name}:${error.kind}`));
      watch('read', client.getConversation('c1'));
      watch('send', client.sendMessage('c1', { text: 'x', clientRequestId: 'request-0008' }));
      watch(
        'custom',
        client.sendMessage(
          'c1',
          { text: 'x', clientRequestId: 'request-0009' },
          { timeoutMs: 300 },
        ),
      );
      await vi.advanceTimersByTimeAsync(60);
      expect(outcomes).toEqual(['read:timeout']);
      await vi.advanceTimersByTimeAsync(300);
      expect(outcomes).toEqual(['read:timeout', 'custom:timeout']);
      await vi.advanceTimersByTimeAsync(700);
      expect(outcomes).toEqual(['read:timeout', 'custom:timeout', 'send:timeout']);
    } finally {
      vi.useRealTimers();
    }
  });
});
