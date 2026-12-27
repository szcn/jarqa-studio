import { readdirSync, readFileSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { ProvidersResponse, ProviderStatus, ProviderTestResult } from '@studio/contracts';
import type { ExecutionEvent } from '@studio/contracts';
import type { FastifyInstance } from 'fastify';
import { AnthropicApiProvider } from '../src/providers/anthropic-api.ts';
import {
  accepted,
  chat,
  count,
  create,
  createDone,
  detail,
  expectApiError,
  getMessage,
  idle,
  ofType,
  post,
  rid,
  sendDone,
  textOf,
} from './chat-helpers.ts';
import type { Injected } from './chat-helpers.ts';
import { CONNECTED, deferred, MemoryCredentialStore, ScriptedProvider } from './fake-provider.ts';
import { captureLogger, onCleanup, startApp, tempDir, waitFor } from './helpers.ts';

const KIND = 'claude-local';

async function providers(app: FastifyInstance): Promise<ProvidersResponse> {
  const res = await app.inject({ method: 'GET', url: '/api/providers' });
  expect(res.statusCode, res.body).toBe(200);
  return ProvidersResponse.parse(res.json());
}

async function check(app: FastifyInstance, kind: string = KIND): Promise<ProviderStatus> {
  const res = await post(app, `/api/providers/${kind}/check`);
  expect(res.statusCode, res.body).toBe(200);
  return ProviderStatus.parse(res.json());
}

function runtimeEvents(events: ExecutionEvent[]): string[] {
  return events.filter((e) => e.type.startsWith('runtime.')).map((e) => e.type);
}

describe('provider registry', () => {
  it('runs one discovery for a never-checked provider, however many callers ask', async () => {
    const provider = new ScriptedProvider();
    const gate = deferred();
    provider.discoverGate = gate.promise;
    const { app } = await chat({ provider });
    const both = Promise.all([providers(app), providers(app)]);
    await waitFor(() => provider.discoverCount >= 1);
    await new Promise((resolve) => setImmediate(resolve));
    gate.resolve();
    const [a, b] = await both;
    expect(provider.discoverCount).toBe(1);
    expect(a).toEqual(b);
    expect(a!.defaultKind).toBe(KIND);
    expect(a!.providers).toHaveLength(1);
    expect(a!.providers[0]).toMatchObject({
      kind: KIND,
      state: 'connected',
      installed: true,
      authenticated: true,
      runtimeReachable: true,
      remedy: null,
      version: '9.9.9',
      authMethod: 'subscription',
      subscriptionType: 'test',
      credentialStored: false,
      defaultModel: 'alpha',
      rateLimit: null,
      detail: null,
      lastConnectedAt: null,
      capabilities: { streaming: true, nativeResume: true, cancel: true },
    });
    expect(a!.providers[0]!.models.map((m) => m.id)).toEqual(['alpha', 'beta']);
    expect(a!.providers[0]!.checkedAt).not.toBeNull();

    // Already checked: listing does not look again.
    await providers(app);
    expect(provider.discoverCount).toBe(1);
  });

  it('re-runs discovery on POST check and shares concurrent checks', async () => {
    const { app, provider } = await chat();
    await providers(app);
    expect(provider.discoverCount).toBe(1);
    const first = await check(app);
    expect(provider.discoverCount).toBe(2);
    const second = await check(app);
    expect(provider.discoverCount).toBe(3);
    expect(Date.parse(second.checkedAt!)).toBeGreaterThanOrEqual(Date.parse(first.checkedAt!));

    const gate = deferred();
    provider.discoverGate = gate.promise;
    const pair = Promise.all([check(app), check(app)]);
    await waitFor(() => provider.discoverCount >= 4);
    await new Promise((resolve) => setImmediate(resolve));
    gate.resolve();
    await pair;
    expect(provider.discoverCount).toBe(4);
  });

  it('answers 404 for a provider that is not registered and 400 for an unknown kind', async () => {
    const { app } = await chat();
    expectApiError(await post(app, '/api/providers/anthropic-api/check'), 404, 'not_found');
    expectApiError(await post(app, '/api/providers/anthropic-api/test'), 404, 'not_found');
    expectApiError(await post(app, '/api/providers/openai/check'), 400, 'validation_failed');
    const none = await startApp();
    expect(ProvidersResponse.parse((await none.app.inject('/api/providers')).json())).toEqual({
      providers: [],
      defaultKind: KIND,
    });
  });

  it('publishes runtime events exactly when the state changes', async () => {
    const { app, provider, events } = await chat();
    await check(app);
    expect(runtimeEvents(events)).toEqual(['runtime.connected']);
    await check(app);
    await providers(app);
    expect(runtimeEvents(events)).toEqual(['runtime.connected']);

    provider.discovery = {
      ...CONNECTED,
      state: 'not_installed',
      installed: false,
      remedy: 'install',
      detail: 'Claude Code bulunamadı.',
    };
    const gone = await check(app);
    expect(gone).toMatchObject({ state: 'not_installed', installed: false, remedy: 'install' });
    expect(runtimeEvents(events)).toEqual(['runtime.connected', 'runtime.disconnected']);
    expect(ofType(events, 'runtime.disconnected')[0]!.payload).toEqual({
      providerKind: KIND,
      reason: 'Claude Code bulunamadı.',
    });
    await check(app);
    expect(runtimeEvents(events)).toHaveLength(2);

    provider.discovery = { ...CONNECTED };
    await check(app);
    await check(app);
    expect(runtimeEvents(events)).toEqual([
      'runtime.connected',
      'runtime.disconnected',
      'runtime.connected',
    ]);
    expect(ofType(events, 'runtime.connected')[0]!.payload).toEqual({ providerKind: KIND });
  });

  it('does not announce a disconnection for a provider that was never connected', async () => {
    const provider = new ScriptedProvider();
    provider.discovery = {
      ...CONNECTED,
      state: 'authentication_required',
      authenticated: false,
      remedy: 'login',
      detail: 'Giriş yapılmamış.',
    };
    const { app, events } = await chat({ provider });
    expect((await providers(app)).providers[0]).toMatchObject({
      state: 'authentication_required',
      remedy: 'login',
      detail: 'Giriş yapılmamış.',
    });
    expect(runtimeEvents(events)).toEqual([]);
    provider.discovery = { ...CONNECTED };
    await check(app);
    expect(runtimeEvents(events)).toEqual(['runtime.connected']);
  });

  it('reports a discovery that throws as an error state with a redacted reason', async () => {
    const provider = new ScriptedProvider();
    provider.discoverError = new Error(
      'spawn failed for ada@example.com with sk-ant-SECRETSECRETSECRET99 token=abcdef123456',
    );
    const { app } = await chat({ provider });
    const status = (await providers(app)).providers[0]!;
    expect(status).toMatchObject({
      state: 'error',
      remedy: 'retry',
      installed: null,
      authenticated: null,
      runtimeReachable: null,
      models: [],
    });
    expect(status.detail).toContain('spawn failed');
    expect(status.detail).not.toMatch(/SECRETSECRET|ada@example|abcdef123456/);
    expect(status.checkedAt).not.toBeNull();
    // `error` is not a state that blocks trying: the turn is attempted for real.
    provider.discoverError = null;
    expect((await check(app)).state).toBe('connected');
  });

  it('flips to authentication_required with a remedy when a turn fails that way', async () => {
    const { app, provider, events } = await chat();
    provider.script = async function* () {
      yield {
        type: 'error',
        error: {
          code: 'authentication_required',
          message: 'Oturum süresi doldu.',
          retryable: false,
        },
      };
    };
    const first = await create(app, 'soru');
    await idle(app, first.conversation.id);
    const status = (await providers(app)).providers[0]!;
    expect(status).toMatchObject({
      state: 'authentication_required',
      authenticated: false,
      remedy: 'login',
      detail: 'Oturum süresi doldu.',
    });
    expect(runtimeEvents(events)).toEqual(['runtime.connected', 'runtime.disconnected']);
    expect(ofType(events, 'runtime.disconnected')[0]!.payload.reason).toBe('Oturum süresi doldu.');

    // Known to be signed out: the next send is refused up front instead of failing again.
    provider.script = undefined;
    expectApiError(
      await post(app, `/api/conversations/${first.conversation.id}/messages`, {
        text: 'yine',
        clientRequestId: rid(),
      }),
      503,
      'provider_unavailable',
    );
    expect(provider.calls).toHaveLength(1);
    expect((await check(app)).state).toBe('connected');
    await sendDone(app, first.conversation.id, 'yine');
  });

  it('maps turn failures to connection states only when they say something about it', async () => {
    const { app, provider } = await chat();
    const fail = async (code: string) => {
      provider.script = async function* () {
        yield {
          type: 'error',
          error: { code: code as 'network', message: `hata: ${code}`, retryable: true },
        };
      };
      const turn = await create(app, 'soru');
      await idle(app, turn.conversation.id);
      return app.studio.providers.status(KIND)!;
    };
    await check(app);
    expect((await fail('refusal')).state).toBe('connected');
    expect((await fail('internal')).state).toBe('connected');
    expect((await fail('unsupported')).state).toBe('connected');
    expect(await fail('network')).toMatchObject({
      state: 'disconnected',
      runtimeReachable: false,
      remedy: 'retry',
      detail: 'hata: network',
    });
    expect((await fail('rate_limited')).state).toBe('rate_limited');
    await check(app);
    expect(await fail('provider_not_installed')).toMatchObject({
      state: 'not_installed',
      installed: false,
      remedy: 'install',
    });
  });

  it('records the last successful call and keeps it across a restart', async () => {
    const dataDir = tempDir();
    const one = await chat({ dataDir });
    expect((await providers(one.app)).providers[0]!.lastConnectedAt).toBeNull();
    const before = Date.now();
    await createDone(one.app, 'merhaba');
    const status = (await providers(one.app)).providers[0]!;
    expect(status.lastConnectedAt).not.toBeNull();
    expect(Date.parse(status.lastConnectedAt!)).toBeGreaterThanOrEqual(before - 1);
    expect(status.state).toBe('connected');
    await one.app.close();

    const two = await chat({ dataDir });
    // Known before any discovery or call in the new process.
    expect(two.app.studio.providers.status(KIND)).toMatchObject({
      lastConnectedAt: status.lastConnectedAt,
      checkedAt: null,
    });
    expect((await providers(two.app)).providers[0]!.lastConnectedAt).toBe(status.lastConnectedAt);
  });

  it('does not record a failed or cancelled call as a connection', async () => {
    const { app, provider } = await chat();
    provider.script = async function* () {
      yield { type: 'error', error: { code: 'internal', message: 'x', retryable: true } };
    };
    const turn = await create(app, 'soru');
    await idle(app, turn.conversation.id);
    expect((await providers(app)).providers[0]!.lastConnectedAt).toBeNull();
    expect(count(app, 'provider_state')).toBe(0);
  });

  const limitedTurn = (provider: ScriptedProvider, resetsAt: string | null): void => {
    provider.script = async function* () {
      yield { type: 'rate_limit', status: 'rejected', limitType: 'five_hour', resetsAt };
      yield {
        type: 'error',
        error: { code: 'rate_limited', message: 'Kullanım sınırı doldu.', retryable: true },
      };
    };
  };

  it('becomes rate_limited on a rejected limit and stays so through a discovery', async () => {
    const { app, provider, events } = await chat();
    const resetsAt = new Date(Date.now() + 3_600_000).toISOString();
    limitedTurn(provider, resetsAt);
    const turn = await create(app, 'soru');
    await idle(app, turn.conversation.id);
    const limited = (await providers(app)).providers[0]!;
    expect(limited.state).toBe('rate_limited');
    expect(limited.rateLimit).toMatchObject({ status: 'rejected', type: 'five_hour', resetsAt });
    expect(ofType(events, 'runtime.rate_limited').map((e) => e.payload)).toEqual([
      { providerKind: KIND, resetsAt },
    ]);

    // Discovery cannot see the limit; what a real call observed wins until it resets.
    expect((await check(app)).state).toBe('rate_limited');
    expect((await check(app)).rateLimit?.resetsAt).toBe(resetsAt);
    expect(ofType(events, 'runtime.rate_limited')).toHaveLength(1);
    expect(runtimeEvents(events)).toEqual(['runtime.connected', 'runtime.rate_limited']);

    // rate_limited does not block trying; the provider itself then says the limit is over.
    provider.script = async function* (input) {
      yield { type: 'rate_limit', status: 'allowed', limitType: 'five_hour', resetsAt: null };
      yield* provider.echo(input);
    };
    await createDone(app, 'yine');
    expect((await providers(app)).providers[0]).toMatchObject({
      state: 'connected',
      rateLimit: { status: 'allowed' },
    });
    expect(runtimeEvents(events).at(-1)).toBe('runtime.connected');
  });

  it('treats a call that succeeds as the end of an earlier rejection', async () => {
    const { app, provider, events } = await chat();
    limitedTurn(provider, new Date(Date.now() + 3_600_000).toISOString());
    const turn = await create(app, 'soru');
    await idle(app, turn.conversation.id);
    expect(app.studio.providers.status(KIND)!.state).toBe('rate_limited');
    provider.script = undefined;
    await createDone(app, 'yine');
    expect((await providers(app)).providers[0]).toMatchObject({
      state: 'connected',
      rateLimit: null,
    });
    expect((await check(app)).state).toBe('connected');
    expect(runtimeEvents(events)).toEqual([
      'runtime.connected',
      'runtime.rate_limited',
      'runtime.connected',
    ]);
  });

  it('returns to connected at the next discovery once the limit has reset', async () => {
    const { app, provider, events } = await chat();
    const resetsAt = new Date(Date.now() + 120).toISOString();
    limitedTurn(provider, resetsAt);
    const turn = await create(app, 'soru');
    await idle(app, turn.conversation.id);
    expect(app.studio.providers.status(KIND)!.rateLimit?.status).toBe('rejected');
    await waitFor(() => Date.now() > Date.parse(resetsAt));
    expect((await check(app)).state).toBe('connected');
    expect(runtimeEvents(events).at(-1)).toBe('runtime.connected');
  });

  it('keeps the state on a mere warning', async () => {
    const { app, provider, events } = await chat();
    provider.script = async function* (input) {
      yield { type: 'rate_limit', status: 'warning', limitType: 'weekly', resetsAt: null };
      yield* provider.echo(input);
    };
    await createDone(app, 'soru');
    expect((await providers(app)).providers[0]).toMatchObject({
      state: 'connected',
      rateLimit: { status: 'warning', type: 'weekly', resetsAt: null },
    });
    expect(ofType(events, 'runtime.rate_limited')).toHaveLength(0);
  });
});

describe('POST /api/providers/:kind/test', () => {
  it('makes exactly one ephemeral model call and reports it', async () => {
    const { app, provider, events } = await chat();
    const res = await post(app, `/api/providers/${KIND}/test`);
    expect(res.statusCode, res.body).toBe(200);
    const result = ProviderTestResult.parse(res.json());
    expect(result).toMatchObject({ ok: true, kind: KIND, model: 'alpha', detail: null });
    expect(result.firstTokenMs).not.toBeNull();
    expect(result.durationMs).toBeGreaterThanOrEqual(result.firstTokenMs!);
    expect(result.status.state).toBe('connected');
    expect(result.status.lastConnectedAt).not.toBeNull();

    expect(provider.calls).toHaveLength(1);
    expect(provider.calls[0]).toMatchObject({
      ephemeral: true,
      session: { id: null, resumeAt: null },
      history: [],
      model: 'alpha',
    });
    expect(provider.sessions.size).toBe(0);
    expect(provider.running).toBe(0);
    // A connection test is not a conversation.
    for (const table of ['conversations', 'messages', 'client_requests'])
      expect(count(app, table)).toBe(0);
    expect(
      events.some((e) => e.type.startsWith('message.') || e.type.startsWith('conversation.')),
    ).toBe(false);
  });

  it('uses the requested model', async () => {
    const { app, provider } = await chat();
    const res = await post(app, `/api/providers/${KIND}/test`, { model: 'beta' });
    expect(ProviderTestResult.parse(res.json())).toMatchObject({ ok: true, model: 'beta' });
    expect(provider.calls[0]!.model).toBe('beta');
    expectApiError(
      await post(app, `/api/providers/${KIND}/test`, { model: 'x'.repeat(201) }),
      400,
      'validation_failed',
    );
    expect(provider.calls).toHaveLength(1);
  });

  it('reports a failed call with its reason and updates the status', async () => {
    const { app, provider } = await chat();
    provider.script = async function* () {
      yield {
        type: 'error',
        error: { code: 'authentication_required', message: 'Giriş gerekli.', retryable: false },
      };
    };
    const result = ProviderTestResult.parse(
      (await post(app, `/api/providers/${KIND}/test`)).json(),
    );
    expect(result).toMatchObject({
      ok: false,
      detail: 'Giriş gerekli.',
      firstTokenMs: null,
      status: { state: 'authentication_required', remedy: 'login', lastConnectedAt: null },
    });
    expect(provider.calls).toHaveLength(1);
  });

  it('reports a provider that throws without leaking secrets from the error', async () => {
    const { app, provider } = await chat();
    provider.script = async function* () {
      yield { type: 'model', model: 'alpha-1' };
      throw new Error('boom sk-ant-SECRETSECRETSECRET99 ada@example.com');
    };
    const res = await post(app, `/api/providers/${KIND}/test`);
    const result = ProviderTestResult.parse(res.json());
    expect(result.ok).toBe(false);
    expect(result.model).toBe('alpha-1');
    expect(result.detail).toContain('boom');
    expect(res.body).not.toMatch(/SECRETSECRET|ada@example/);
    expect(provider.running).toBe(0);
  });

  it('treats a stream that ends without an answer as a failure', async () => {
    const { app, provider } = await chat();
    provider.script = async function* () {
      yield { type: 'text', text: 'yarım' };
    };
    const result = ProviderTestResult.parse(
      (await post(app, `/api/providers/${KIND}/test`)).json(),
    );
    expect(result.ok).toBe(false);
    expect(result.detail).not.toBeNull();
    expect(result.status.lastConnectedAt).toBeNull();
  });
});

/* ---- A local stand-in for api.anthropic.com (test-only) ---- */

interface FakeApi {
  url: string;
  /** The only key the fake accepts. */
  key: string;
  requests: Array<{ method: string; url: string; key: string | undefined; body: unknown }>;
  /** When true a streamed answer stops after its first chunk and never finishes. */
  hang: boolean;
  /** Message requests whose connection the client closed before the answer finished. */
  aborted: number;
}

const MODELS = [
  {
    type: 'model',
    id: 'claude-test-1',
    display_name: 'Claude Test 1',
    created_at: '2026-01-01T00:00:00Z',
  },
  {
    type: 'model',
    id: 'claude-test-2',
    display_name: 'Claude Test 2',
    created_at: '2026-01-01T00:00:00Z',
  },
];

function sse(res: ServerResponse, event: Record<string, unknown> & { type: string }): void {
  res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
}

async function fakeAnthropic(key: string): Promise<FakeApi> {
  const api: FakeApi = { url: '', key, requests: [], hang: false, aborted: 0 };
  const open = new Set<ServerResponse>();
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    let raw = '';
    req.on('data', (chunk: Buffer) => (raw += chunk.toString()));
    req.on('end', () => {
      // The SDK sends the key as `x-api-key` or as a Bearer token, depending on its version.
      const given =
        req.headers['x-api-key'] ?? req.headers.authorization?.replace(/^Bearer\s+/i, '');
      const body: unknown = raw === '' ? null : JSON.parse(raw);
      api.requests.push({
        method: req.method ?? '',
        url: req.url ?? '',
        key: typeof given === 'string' ? given : undefined,
        body,
      });
      const json = (status: number, payload: unknown): void => {
        res.writeHead(status, { 'content-type': 'application/json', 'request-id': 'req_test' });
        res.end(JSON.stringify(payload));
      };
      if (given !== api.key)
        return json(401, {
          type: 'error',
          error: { type: 'authentication_error', message: 'invalid x-api-key' },
        });
      if (req.method === 'GET' && req.url?.startsWith('/v1/models'))
        return json(200, {
          data: MODELS,
          has_more: false,
          first_id: MODELS[0]!.id,
          last_id: MODELS[1]!.id,
        });
      if (req.method === 'POST' && req.url?.startsWith('/v1/messages')) {
        const request = body as {
          model: string;
          stream?: boolean;
          messages: Array<{ role: string; content: string }>;
        };
        const answer = `API yanıtı: ${request.messages.at(-1)!.content}`;
        open.add(res);
        let finished = false;
        res.on('close', () => {
          open.delete(res);
          if (!finished) api.aborted += 1;
        });
        res.writeHead(200, { 'content-type': 'text/event-stream', 'request-id': 'req_test' });
        sse(res, {
          type: 'message_start',
          message: {
            id: 'msg_test',
            type: 'message',
            role: 'assistant',
            model: `${request.model}-20260101`,
            content: [],
            stop_reason: null,
            stop_sequence: null,
            usage: { input_tokens: 21, output_tokens: 1 },
          },
        });
        sse(res, {
          type: 'content_block_start',
          index: 0,
          content_block: { type: 'text', text: '' },
        });
        const half = Math.ceil(answer.length / 2);
        sse(res, {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'text_delta', text: answer.slice(0, half) },
        });
        if (api.hang) return;
        sse(res, {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'text_delta', text: answer.slice(half) },
        });
        sse(res, { type: 'content_block_stop', index: 0 });
        sse(res, {
          type: 'message_delta',
          delta: { stop_reason: 'end_turn', stop_sequence: null },
          usage: { output_tokens: 9 },
        });
        sse(res, { type: 'message_stop' });
        finished = true;
        res.end();
        return;
      }
      json(404, { type: 'error', error: { type: 'not_found_error', message: 'not found' } });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  onCleanup(
    () =>
      new Promise<void>((resolve) => {
        for (const res of open) res.destroy();
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  );
  const address = server.address();
  if (typeof address !== 'object' || address === null) throw new Error('no address');
  api.url = `http://127.0.0.1:${address.port}`;
  return api;
}

const KEY = 'sk-ant-api03-TESTONLY-0123456789abcdefABCDEF_xyz';
const API = 'anthropic-api';
const CREDENTIAL = '/api/providers/anthropic-api/credential';

async function withApi(options: Parameters<typeof chat>[0] = {}) {
  const api = await fakeAnthropic(KEY);
  const credentials = new MemoryCredentialStore();
  const local = new ScriptedProvider();
  const remote = new AnthropicApiProvider({ credentials, baseURL: api.url });
  const { app, dataDir } = await startApp({ providers: [local, remote], credentials, ...options });
  const events: ExecutionEvent[] = [];
  app.studio.bus.subscribe((e) => events.push(e));
  const apiStatus = async (): Promise<ProviderStatus> =>
    (await providers(app)).providers.find((p) => p.kind === API)!;
  const putKey = (apiKey: string): Promise<Injected> =>
    app.inject({ method: 'PUT', url: CREDENTIAL, payload: { apiKey } });
  return { app, api, credentials, local, events, dataDir, apiStatus, putKey };
}

function filesUnder(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const file = path.join(dir, name);
    return statSync(file).isDirectory() ? filesUnder(file) : [file];
  });
}

describe('API key credential and the Anthropic API provider', () => {
  it('is not configured until a key is stored', async () => {
    const { apiStatus, api, events } = await withApi();
    expect(await apiStatus()).toMatchObject({
      kind: API,
      state: 'not_configured',
      remedy: 'add_key',
      credentialStored: false,
      authMethod: 'none',
      models: [],
      capabilities: { nativeResume: false },
    });
    expect(api.requests).toEqual([]);
    expect(events.filter((e) => e.type === 'runtime.disconnected')).toEqual([]);
  });

  it('stores the key, connects with it and never echoes it', async () => {
    const { app, api, credentials, putKey } = await withApi();
    const res = await putKey(KEY);
    expect(res.statusCode, res.body).toBe(200);
    const status = ProviderStatus.parse(res.json());
    expect(status).toMatchObject({
      kind: API,
      state: 'connected',
      credentialStored: true,
      authenticated: true,
      runtimeReachable: true,
      authMethod: 'api_key',
      remedy: null,
      detail: null,
      defaultModel: 'claude-test-1',
    });
    expect(status.models).toEqual([
      { id: 'claude-test-1', displayName: 'Claude Test 1' },
      { id: 'claude-test-2', displayName: 'Claude Test 2' },
    ]);
    expect(credentials.value).toBe(KEY);
    // The key was really used against the API, and only there.
    expect(api.requests.at(-1)).toMatchObject({ method: 'GET', key: KEY });
    expect(api.requests.at(-1)!.url).toMatch(/^\/v1\/models/);
    expect(res.body).not.toContain(KEY);
    expect(res.body).not.toContain(KEY.slice(-8));
    expect((await app.inject('/api/providers')).body).not.toContain(KEY.slice(-8));
  });

  it('rejects malformed keys without storing or echoing them', async () => {
    const { api, credentials, putKey, app } = await withApi();
    const bad = [
      'kısa',
      'sk-ant-key with spaces inside it 123',
      'sk-ant-key\nadd-generic-password -s x',
      'sk-ant-"quoted"-0123456789012345',
      'x'.repeat(501),
    ];
    for (const apiKey of bad) {
      const res = await putKey(apiKey);
      expectApiError(res, 400, 'validation_failed');
      expect(res.body, apiKey).not.toContain(apiKey.slice(0, 12));
    }
    for (const payload of [{}, { apiKey: 123456 }, { key: KEY }])
      expectApiError(
        await app.inject({ method: 'PUT', url: CREDENTIAL, payload }),
        400,
        'validation_failed',
      );
    expect(credentials.value).toBeNull();
    expect(api.requests).toEqual([]);
  });

  it('clears the key on DELETE', async () => {
    const { app, credentials, putKey, apiStatus } = await withApi();
    await putKey(KEY);
    const res = await app.inject({ method: 'DELETE', url: CREDENTIAL });
    expect(res.statusCode, res.body).toBe(200);
    expect(ProviderStatus.parse(res.json())).toMatchObject({
      state: 'not_configured',
      credentialStored: false,
      remedy: 'add_key',
      authMethod: 'none',
      models: [],
      defaultModel: null,
    });
    expect(credentials.value).toBeNull();
    // Deleting again is harmless.
    expect((await app.inject({ method: 'DELETE', url: CREDENTIAL })).statusCode).toBe(200);
    expect((await apiStatus()).state).toBe('not_configured');
    expectApiError(
      await post(app, '/api/conversations', {
        text: 'x',
        clientRequestId: rid(),
        providerKind: API,
        model: 'claude-test-1',
      }),
      503,
      'provider_unavailable',
    );
  });

  it('asks for a replacement when the API rejects the stored key', async () => {
    const { api, putKey, credentials } = await withApi();
    const wrong = 'sk-ant-api03-WRONGWRONGWRONGWRONGWRONG-000';
    const res = await putKey(wrong);
    expect(res.statusCode, res.body).toBe(200);
    expect(ProviderStatus.parse(res.json())).toMatchObject({
      state: 'authentication_required',
      remedy: 'replace_key',
      credentialStored: true,
      authenticated: false,
      authMethod: 'api_key',
      models: [],
    });
    expect(res.body).not.toContain(wrong);
    expect(res.body).not.toContain('WRONGWRONG');
    expect(credentials.value).toBe(wrong);
    expect(api.requests.at(-1)!.key).toBe(wrong);

    expect(ProviderStatus.parse((await putKey(KEY)).json()).state).toBe('connected');
  });

  it('answers 503 when the machine has no secure store and 404 without the provider', async () => {
    const { credentials, putKey, apiStatus } = await withApi();
    credentials.available = false;
    expectApiError(await putKey(KEY), 503, 'provider_unavailable');
    expect(credentials.value).toBeNull();
    expect((await apiStatus()).state).toBe('unsupported');

    const bare = await chat();
    expectApiError(
      await bare.app.inject({ method: 'PUT', url: CREDENTIAL, payload: { apiKey: KEY } }),
      404,
      'not_found',
    );
    expectApiError(await bare.app.inject({ method: 'DELETE', url: CREDENTIAL }), 404, 'not_found');
  });

  it('reports an unsupported provider when no secure store exists', async () => {
    const api = await fakeAnthropic(KEY);
    const credentials = new MemoryCredentialStore();
    credentials.available = false;
    const { app } = await startApp({
      providers: [new AnthropicApiProvider({ credentials, baseURL: api.url })],
      credentials,
    });
    expect((await providers(app)).providers[0]).toMatchObject({
      state: 'unsupported',
      remedy: null,
      credentialStored: false,
    });
    expectApiError(
      await post(app, '/api/conversations', {
        text: 'x',
        clientRequestId: rid(),
        providerKind: API,
      }),
      503,
      'provider_unavailable',
    );
  });

  it('streams a full turn through the API and sends the history as messages', async () => {
    const { app, api, putKey, events, local } = await withApi();
    await putKey(KEY);
    const first = await createDone(app, 'ilk soru', { providerKind: API, model: 'claude-test-1' });
    const id = first.conversation.id;
    expect(first.conversation).toMatchObject({ providerKind: API, model: 'claude-test-1' });

    const answer = await getMessage(app, id, first.assistantMessage.id);
    expect(answer).toMatchObject({
      status: 'completed',
      model: 'claude-test-1-20260101',
      stopReason: 'end_turn',
      usage: { inputTokens: 21, outputTokens: 9 },
      sessionMode: 'new',
    });
    expect(textOf(answer)).toBe('API yanıtı: ilk soru');

    const second = await sendDone(app, id, 'ikinci soru');
    expect(textOf(await getMessage(app, id, second.assistantMessage.id))).toBe(
      'API yanıtı: ikinci soru',
    );
    const calls = api.requests.filter((r) => r.method === 'POST');
    expect(calls).toHaveLength(2);
    expect(calls.every((c) => c.key === KEY)).toBe(true);
    expect(calls[0]!.body).toMatchObject({
      model: 'claude-test-1',
      stream: true,
      messages: [{ role: 'user', content: 'ilk soru' }],
    });
    expect((calls[1]!.body as { messages: unknown }).messages).toEqual([
      { role: 'user', content: 'ilk soru' },
      { role: 'assistant', content: 'API yanıtı: ilk soru' },
      { role: 'user', content: 'ikinci soru' },
    ]);
    expect((calls[0]!.body as { system?: unknown }).system).toEqual(expect.any(String));
    expect(local.calls).toHaveLength(0);
    expect(app.studio.stores.conversations.getConversation(id)?.providerSessionId).toBeNull();
    expect(ofType(events, 'message.completed')).toHaveLength(2);
    const status = app.studio.providers.status(API)!;
    expect(status.lastConnectedAt).not.toBeNull();
    expect(app.studio.providers.status('claude-local')!.lastConnectedAt).toBeNull();
  });

  it('uses the provider default when the conversation has no model', async () => {
    const { app, api, putKey } = await withApi();
    await putKey(KEY);
    const first = await createDone(app, 'modelsiz', { providerKind: API });
    const answer = await getMessage(app, first.conversation.id, first.assistantMessage.id);
    expect(answer.error).toBeNull();
    expect(answer.status).toBe('completed');
    const calls = api.requests.filter((r) => r.method === 'POST');
    expect(calls).toHaveLength(1);
    expect((calls[0]!.body as { model: string }).model).toBe('claude-test-1');
    expect((await detail(app, first.conversation.id)).conversation.model).toBeNull();
  });

  it('closes the HTTP request when the answer is cancelled mid-stream', async () => {
    const { app, api, putKey } = await withApi();
    await putKey(KEY);
    api.hang = true;
    const first = await create(app, 'uzun soru', { providerKind: API, model: 'claude-test-1' });
    const id = first.conversation.id;
    const half = 'API yanıtı: uzun soru'.slice(0, 11);
    await waitFor(
      () =>
        textOf(
          app.studio.engine.live(
            app.studio.stores.conversations.getMessage(id, first.assistantMessage.id)!,
          ),
        ) === half,
    );
    expect(api.aborted).toBe(0);

    const res = await post(app, `/api/conversations/${id}/cancel`);
    expect(res.statusCode).toBe(200);
    await waitFor(() => api.aborted === 1);
    const message = await getMessage(app, id, first.assistantMessage.id);
    expect(message.status).toBe('cancelled');
    expect(textOf(message)).toBe(half);
    expect(message.error).toBeNull();
    expect((await detail(app, id)).conversation.activeMessageId).toBeNull();
  });

  it('closes the HTTP request when the server shuts down mid-stream', async () => {
    const { app, api, putKey } = await withApi();
    await putKey(KEY);
    api.hang = true;
    const first = await create(app, 'kapanış', { providerKind: API, model: 'claude-test-1' });
    await waitFor(() => api.requests.some((r) => r.method === 'POST'));
    await waitFor(() => app.studio.engine.activeCount === 1);
    await app.close();
    await waitFor(() => api.aborted === 1);
    expect(first.assistantMessage.status).toBe('streaming');
  });

  it('fails the turn and asks for a new key when the API rejects it during a call', async () => {
    const { app, api, putKey, events } = await withApi();
    await putKey(KEY);
    api.key = 'sk-ant-api03-ROTATEDROTATEDROTATEDROTATED-1';
    const first = await create(app, 'soru', { providerKind: API, model: 'claude-test-1' });
    const id = first.conversation.id;
    await idle(app, id);
    const failed = await getMessage(app, id, first.assistantMessage.id);
    expect(failed.status).toBe('failed');
    expect(failed.error).toMatchObject({ code: 'authentication_required', retryable: false });
    expect(JSON.stringify(failed)).not.toContain(KEY);
    expect(app.studio.providers.status(API)).toMatchObject({
      state: 'authentication_required',
      remedy: 'replace_key',
      authenticated: false,
    });
    expect(ofType(events, 'runtime.disconnected').map((e) => e.payload.providerKind)).toEqual([
      API,
    ]);
    expect(JSON.stringify(events)).not.toContain(KEY);
  });

  it('keeps the key out of every response, log line, table and file', async () => {
    const { logger, lines } = await captureLogger('debug');
    const dataDir = tempDir();
    const { app, api, putKey } = await withApi({ dataDir, logger });
    const bodies: string[] = [];
    const record = (res: Injected): Injected => {
      bodies.push(res.body, JSON.stringify(res.headers));
      return res;
    };

    record(await putKey(KEY));
    record(await app.inject('/api/providers'));
    record(await post(app, `/api/providers/${API}/check`));
    record(await post(app, `/api/providers/${API}/test`, { model: 'claude-test-1' }));
    const turn = accepted(
      record(
        await post(app, '/api/conversations', {
          text: 'anahtar sızıyor mu?',
          clientRequestId: rid(),
          providerKind: API,
          model: 'claude-test-1',
        }),
      ),
    );
    await idle(app, turn.conversation.id);
    record(await app.inject(`/api/conversations/${turn.conversation.id}`));
    // A rejected key and a malformed one must not surface either.
    const wrong = 'sk-ant-api03-WRONGWRONGWRONGWRONGWRONG-000';
    record(await putKey(wrong));
    record(await post(app, `/api/providers/${API}/test`, { model: 'claude-test-1' }));
    const malformed = 'sk-ant-api03-MALFORMED KEY WITH SPACES';
    record(await putKey(malformed));
    record(await putKey(KEY));
    record(await app.inject({ method: 'DELETE', url: CREDENTIAL }));
    expect(api.requests.some((r) => r.key === KEY && r.method === 'POST')).toBe(true);
    expect(api.requests.some((r) => r.key === wrong)).toBe(true);

    const sqlite = app.studio.database.sqlite;
    const tables = (
      sqlite.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{
        name: string;
      }>
    ).map((t) => t.name);
    expect(tables).toEqual(expect.arrayContaining(['events', 'messages', 'provider_state']));
    const rows = tables.map((t) => JSON.stringify(sqlite.prepare(`SELECT * FROM "${t}"`).all()));
    const eventLog = JSON.stringify(app.studio.stores.events.readAfter(0, 10_000));
    await app.close();

    const files = filesUnder(dataDir);
    expect(files.some((f) => f.endsWith('studio.db'))).toBe(true);
    const disk = files.map((f) => readFileSync(f).toString('latin1'));
    const log = lines.map((line) => JSON.stringify(line));
    expect(log.length).toBeGreaterThan(10);

    const haystacks = {
      responses: bodies,
      logs: log,
      tables: rows,
      events: [eventLog],
      files: disk,
    };
    for (const secret of [KEY, wrong, 'TESTONLY-0123456789', 'WRONGWRONG', 'MALFORMED KEY']) {
      for (const [where, texts] of Object.entries(haystacks))
        expect(
          texts.some((t) => t.includes(secret)),
          `${secret} found in ${where}`,
        ).toBe(false);
    }
  });
});
