/**
 * K-342 (FAZ 10, pod): identity from the sign-in proxy's header, `/api/me`, each person's
 * Claude account (write-only token), and the Claude Code provider running a turn with the
 * acting person's token. The Agent SDK's `query` is replaced by a script; no process starts.
 */
import { chmodSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type * as Sdk from '@anthropic-ai/claude-agent-sdk';
import { DeploymentFacts } from '@studio/contracts';
import type { ClaudeAccountStatus } from '@studio/contracts';
import { loadConfig } from '../src/config.ts';
import type { RuntimeEvent, TurnInput } from '../src/providers/types.ts';
import { startApp, tempDir } from './helpers.ts';

const sdk = vi.hoisted(() => ({
  play: null as null | ((options: Record<string, unknown>) => AsyncGenerator<unknown>),
}));

vi.mock('@anthropic-ai/claude-agent-sdk', async (original) => ({
  ...(await original<typeof Sdk>()),
  query: ({ options }: { options: Record<string, unknown> }) => {
    const stream = sdk.play!(options);
    return Object.assign(stream, { interrupt: async () => {}, close: () => {} });
  },
}));

const { ACCOUNT_TOKEN_MASK, ClaudeCodeProvider } = await import('../src/providers/claude-code.ts');

// Synthetic values in the shapes the real ones have.
const TOKEN = `sk-ant-oat01-${'SenteticJeton_'.repeat(4)}abc`;
const API_KEY = `sk-ant-api03-${'x'.repeat(40)}`;
const ALICE = { 'x-forwarded-email': 'Ayse.Yilmaz@example.test' };
const BOB = { 'x-forwarded-email': 'bora@example.test' };
const POD = { deployment: 'pod' as const, identityHeader: 'x-forwarded-email' };

describe('K-342: configuration', () => {
  it('local by default; pod names its identity header', () => {
    const local = loadConfig({});
    expect(local.deployment).toBeUndefined();
    expect(local.identityHeader).toBeUndefined();
    const pod = loadConfig({ STUDIO_DEPLOYMENT: 'pod' });
    expect(pod.deployment).toBe('pod');
    expect(pod.identityHeader).toBe('x-forwarded-email');
    expect(
      loadConfig({ STUDIO_DEPLOYMENT: 'pod', STUDIO_IDENTITY_HEADER: 'X-Auth-User' })
        .identityHeader,
    ).toBe('x-auth-user');
    expect(() => loadConfig({ STUDIO_DEPLOYMENT: 'pod', STUDIO_PROXY_SECRET: 'short' })).toThrow();
  });
});

describe('K-342: local mode is unchanged', () => {
  it('no identity, no personal account', async () => {
    const { app } = await startApp();
    const me = await app.inject({ method: 'GET', url: '/api/me' });
    expect(me.statusCode).toBe(200);
    expect(DeploymentFacts.parse(me.json())).toEqual({
      mode: 'local',
      identity: { required: false, present: false, user: null },
      provider: { tokenRequired: false, tokenPresent: false, account: null },
      capabilities: { visibleBrowser: true, localMobile: true, localPaths: true },
    });
    // A header nobody asked for is not believed locally.
    const spoofed = await app.inject({ method: 'GET', url: '/api/me', headers: ALICE });
    expect(spoofed.json().identity.present).toBe(false);
    const account = await app.inject({ method: 'GET', url: '/api/me/claude-account' });
    expect(account.statusCode).toBe(404);
  });
});

describe('K-342: pod identity', () => {
  it('refuses API requests without the identity header; probes stay open', async () => {
    const { app } = await startApp({ config: POD });
    const anonymous = await app.inject({ method: 'GET', url: '/api/me' });
    expect(anonymous.statusCode).toBe(401);
    expect(anonymous.json().error.code).toBe('identity_required');
    expect((await app.inject({ method: 'GET', url: '/api/conversations' })).statusCode).toBe(401);
    expect(
      (await app.inject({ method: 'GET', url: '/api/me', headers: { 'x-forwarded-email': 'a b' } }))
        .statusCode,
    ).toBe(401);
    // The cluster asks by pod address, without a person.
    const health = await app.inject({
      method: 'GET',
      url: '/api/health',
      headers: { host: '10.1.2.3:8901' },
    });
    expect(health.statusCode).toBe(200);
    expect(
      (await app.inject({ method: 'GET', url: '/api/ready', headers: { host: '10.1.2.3:8901' } }))
        .statusCode,
    ).toBe(200);
    // Nothing else is served to a foreign Host.
    expect(
      (
        await app.inject({
          method: 'GET',
          url: '/api/me',
          headers: { ...ALICE, host: '10.1.2.3:8901' },
        })
      ).statusCode,
    ).toBe(403);
  });

  it('names the person without exposing the identity, one user per identity', async () => {
    const { app } = await startApp({ config: POD });
    const first = DeploymentFacts.parse(
      (await app.inject({ method: 'GET', url: '/api/me', headers: ALICE })).json(),
    );
    expect(first.mode).toBe('pod');
    expect(first.identity).toMatchObject({ required: true, present: true });
    expect(first.identity.user!.name).toBe('ayse.yilmaz');
    expect(JSON.stringify(first)).not.toContain('example.test');
    expect(first.provider).toEqual({
      tokenRequired: true,
      tokenPresent: false,
      account: {
        state: 'absent',
        savedAt: null,
        expiresAt: null,
        lastUsedAt: null,
        rejectedAt: null,
      },
    });
    expect(first.capabilities).toEqual({
      visibleBrowser: false,
      localMobile: false,
      localPaths: false,
    });
    const again = (
      await app.inject({
        method: 'GET',
        url: '/api/me',
        headers: { 'x-forwarded-email': 'AYSE.YILMAZ@example.test' },
      })
    ).json();
    expect(again.identity.user.id).toBe(first.identity.user!.id);
    const other = (await app.inject({ method: 'GET', url: '/api/me', headers: BOB })).json();
    expect(other.identity.user.id).not.toBe(first.identity.user!.id);
  });

  it('with a proxy secret, the header alone is not believed', async () => {
    const proxySecret = 'synthetic-proxy-secret-0001';
    const { app } = await startApp({ config: { ...POD, proxySecret } });
    expect((await app.inject({ method: 'GET', url: '/api/me', headers: ALICE })).statusCode).toBe(
      401,
    );
    expect(
      (
        await app.inject({
          method: 'GET',
          url: '/api/me',
          headers: { ...ALICE, 'x-studio-proxy-secret': 'synthetic-proxy-secret-0002' },
        })
      ).statusCode,
    ).toBe(401);
    expect(
      (
        await app.inject({
          method: 'GET',
          url: '/api/me',
          headers: { ...ALICE, 'x-studio-proxy-secret': proxySecret },
        })
      ).statusCode,
    ).toBe(200);
  });

  it('accepts the https origin of its own host behind an ingress', async () => {
    const { app } = await startApp({
      config: { ...POD, host: '0.0.0.0', allowRemote: true, allowedHosts: ['studio.example.test'] },
    });
    const put = (origin: string) =>
      app.inject({
        method: 'PUT',
        url: '/api/me/claude-account',
        headers: {
          ...ALICE,
          host: 'studio.example.test',
          origin,
          'content-type': 'application/json',
        },
        payload: { token: 'x' },
      });
    expect((await put('https://studio.example.test')).statusCode).toBe(400);
    expect((await put('https://evil.example.test')).statusCode).toBe(403);
  });
});

describe('K-342: Claude account', () => {
  const put = (
    app: Awaited<ReturnType<typeof startApp>>['app'],
    headers: object,
    payload: object,
  ) =>
    app.inject({
      method: 'PUT',
      url: '/api/me/claude-account',
      headers: { ...headers, 'content-type': 'application/json' },
      payload,
    });

  it('refuses an API key and anything that is not a setup token', async () => {
    const { app } = await startApp({ config: POD });
    const apiKey = await put(app, ALICE, { token: API_KEY });
    expect(apiKey.statusCode).toBe(400);
    expect(apiKey.json().error.details[0]).toEqual({ path: 'body.token', message: 'api_key' });
    expect(apiKey.body).not.toContain(API_KEY);
    const junk = await put(app, ALICE, { token: 'merhaba dünya' });
    expect(junk.json().error.details[0]).toEqual({ path: 'body.token', message: 'malformed' });
    const past = await put(app, ALICE, { token: TOKEN, expiresAt: '2020-01-01T00:00:00.000Z' });
    expect(past.json().error.details[0]).toEqual({ path: 'body.expiresAt', message: 'expired' });
    expect(
      (await app.inject({ method: 'GET', url: '/api/me', headers: ALICE })).json().provider
        .tokenPresent,
    ).toBe(false);
  });

  it('saves, shows only the status, keeps people apart, removes', async () => {
    const { app, dataDir } = await startApp({ config: POD });
    const saved = await put(app, ALICE, { token: `  ${TOKEN}\n` });
    expect(saved.statusCode).toBe(200);
    const status = saved.json() as ClaudeAccountStatus;
    expect(status.state).toBe('connected');
    expect(Date.parse(status.expiresAt!) - Date.parse(status.savedAt!)).toBe(365 * 86_400_000);
    expect(saved.body).not.toContain(TOKEN);

    const me = (await app.inject({ method: 'GET', url: '/api/me', headers: ALICE })).json();
    expect(me.provider).toMatchObject({ tokenRequired: true, tokenPresent: true });
    expect(JSON.stringify(me)).not.toContain(TOKEN);
    // Another person has no account of their own.
    const bob = (await app.inject({ method: 'GET', url: '/api/me', headers: BOB })).json();
    expect(bob.provider.tokenPresent).toBe(false);
    expect(bob.provider.account.state).toBe('absent');
    // Nothing in the database carries the token.
    expect(readFileSync(path.join(dataDir, 'studio.db')).includes(TOKEN)).toBe(false);

    const removed = await app.inject({
      method: 'DELETE',
      url: '/api/me/claude-account',
      headers: ALICE,
    });
    expect(removed.statusCode).toBe(204);
    expect(
      (await app.inject({ method: 'GET', url: '/api/me/claude-account', headers: ALICE })).json()
        .state,
    ).toBe('absent');
  });

  it('an expired account is not usable', async () => {
    const { app } = await startApp({ config: POD });
    const soon = new Date(Date.now() + 40).toISOString();
    expect((await put(app, ALICE, { token: TOKEN, expiresAt: soon })).statusCode).toBe(200);
    await new Promise((resolve) => setTimeout(resolve, 60));
    const me = (await app.inject({ method: 'GET', url: '/api/me', headers: ALICE })).json();
    expect(me.provider.account.state).toBe('expired');
    expect(me.provider.tokenPresent).toBe(false);
  });
});

describe('K-342: the provider runs a turn with the acting person’s token', () => {
  function fake(): string {
    const dir = tempDir('studio-k342-');
    const executable = path.join(dir, 'claude');
    writeFileSync(executable, '#!/bin/sh\nexit 64\n');
    chmodSync(executable, 0o755);
    return executable;
  }
  const turn = (conversationId: string): TurnInput => ({
    conversationId,
    prompt: 'x',
    model: null,
    session: { id: null, resumeAt: null },
    history: [],
    ephemeral: true,
    signal: new AbortController().signal,
  });
  const collect = async (stream: AsyncIterable<RuntimeEvent>): Promise<RuntimeEvent[]> => {
    const events: RuntimeEvent[] = [];
    for await (const event of stream) events.push(event);
    return events;
  };

  it('token only in that turn’s environment, masked in what the turn emits, usage recorded', async () => {
    const executable = fake();
    const seen: Record<string, unknown>[] = [];
    sdk.play = async function* (options) {
      seen.push(options);
      yield {
        type: 'assistant',
        parent_tool_use_id: null,
        uuid: 'a1',
        session_id: 's1',
        message: { content: [{ type: 'text', text: `env: CLAUDE_CODE_OAUTH_TOKEN=${TOKEN}` }] },
      };
      yield {
        type: 'result',
        subtype: 'success',
        is_error: false,
        stop_reason: 'end_turn',
        result: '',
        session_id: 's1',
        usage: { input_tokens: 1, output_tokens: 1 },
      };
    };
    const calls: string[] = [];
    const provider = new ClaudeCodeProvider({
      workDir: path.join(path.dirname(executable), 'chat'),
      appVersion: '0.0.0-test',
      executablePath: executable,
      env: { PATH: '/usr/bin:/bin', CLAUDE_CODE_OAUTH_TOKEN: 'from-the-server-environment' },
      accounts: {
        forTurn: async (conversationId) =>
          conversationId === 'c-alice'
            ? { token: TOKEN, userId: 'u-alice' }
            : { missing: 'Claude hesabın tanımlı değil.' },
        forDiscovery: async () => null,
        used: (userId) => calls.push(`used:${userId}`),
        rejected: (userId) => calls.push(`rejected:${userId}`),
      },
    });

    const events = await collect(provider.stream(turn('c-alice')));
    expect((seen[0]!.env as Record<string, string>).CLAUDE_CODE_OAUTH_TOKEN).toBe(TOKEN);
    expect(JSON.stringify(events)).not.toContain(TOKEN);
    expect(JSON.stringify(events)).toContain(ACCOUNT_TOKEN_MASK);
    expect(events.at(-1)!.type).toBe('done');
    expect(calls).toEqual(['used:u-alice']);

    // Somebody without an account: no process, a clear reason.
    const refused = await collect(provider.stream(turn('c-bob')));
    expect(seen).toHaveLength(1);
    expect(refused).toEqual([
      {
        type: 'error',
        error: {
          code: 'authentication_required',
          message: 'Claude hesabın tanımlı değil.',
          retryable: false,
        },
      },
    ]);
  });

  it('a token Claude refuses marks the account rejected', async () => {
    const executable = fake();
    sdk.play = async function* () {
      yield {
        type: 'result',
        subtype: 'success',
        is_error: true,
        stop_reason: null,
        result: 'Failed to authenticate. API Error: 401 OAuth access token is invalid.',
        session_id: 's1',
        usage: { input_tokens: 0, output_tokens: 0 },
      };
    };
    const calls: string[] = [];
    const provider = new ClaudeCodeProvider({
      workDir: path.join(path.dirname(executable), 'chat'),
      appVersion: '0.0.0-test',
      executablePath: executable,
      env: { PATH: '/usr/bin:/bin' },
      accounts: {
        forTurn: async () => ({ token: TOKEN, userId: 'u-alice' }),
        forDiscovery: async () => null,
        used: (userId) => calls.push(`used:${userId}`),
        rejected: (userId) => calls.push(`rejected:${userId}`),
      },
    });
    const events = await collect(provider.stream(turn('c-alice')));
    expect(events.at(-1)).toMatchObject({
      type: 'error',
      error: { code: 'authentication_required' },
    });
    expect(calls).toEqual(['rejected:u-alice']);
  });

  it('without the pod option nothing changes: the machine’s own sign-in', async () => {
    const executable = fake();
    let env: Record<string, string> = {};
    sdk.play = async function* (options) {
      env = options.env as Record<string, string>;
      yield {
        type: 'result',
        subtype: 'success',
        is_error: false,
        stop_reason: 'end_turn',
        result: '',
        session_id: 's1',
        usage: { input_tokens: 1, output_tokens: 1 },
      };
    };
    const provider = new ClaudeCodeProvider({
      workDir: path.join(path.dirname(executable), 'chat'),
      appVersion: '0.0.0-test',
      executablePath: executable,
      env: { PATH: '/usr/bin:/bin', CLAUDE_CODE_OAUTH_TOKEN: 'from-the-server-environment' },
    });
    await collect(provider.stream(turn('c1')));
    expect('CLAUDE_CODE_OAUTH_TOKEN' in env).toBe(false);
  });
});

describe('K-342: who acts in a conversation', () => {
  it('the sender of the latest message is its creator; nobody else writes in it; requests carry their person', async () => {
    const { chat, rid } = await import('./chat-helpers.ts');
    const { currentActor } = await import('../src/identity/actor.ts');
    const { waitFor } = await import('./helpers.ts');
    const during: (string | null)[] = [];
    const { app, provider } = await chat({ config: POD });
    provider.script = async function* () {
      during.push(currentActor()?.name ?? null);
      yield { type: 'text', text: 'tamam' };
      yield { type: 'done', stopReason: 'end_turn', usage: null };
    };
    const send = (url: string, headers: Record<string, string>, text: string) =>
      app.inject({
        method: 'POST',
        url,
        headers: { ...headers, 'content-type': 'application/json' },
        payload: { text, clientRequestId: rid() },
      });
    const id = (headers: Record<string, string>) =>
      app
        .inject({ method: 'GET', url: '/api/me', headers })
        .then((r) => r.json().identity.user.id as string);

    const created = await send('/api/conversations', ALICE, 'merhaba');
    expect(created.statusCode, created.body).toBe(202);
    const conversationId = created.json().conversation.id as string;
    const idle = () =>
      app.studio.stores.conversations.getConversation(conversationId)!.conversation
        .activeMessageId === null;
    await waitFor(idle);
    expect(app.studio.identity.actorOfTurn(conversationId)).toBe(await id(ALICE));
    expect(during).toEqual(['ayse.yilmaz']);

    // K-373: on a shared installation a conversation is its creator's alone; somebody else's
    // message is refused as if the conversation did not exist, and nothing changes.
    const other = await send(`/api/conversations/${conversationId}/messages`, BOB, 'ben de');
    expect(other.statusCode, other.body).toBe(404);
    const second = await send(`/api/conversations/${conversationId}/messages`, ALICE, 'devam');
    expect(second.statusCode, second.body).toBe(202);
    await waitFor(idle);
    expect(app.studio.identity.actorOfTurn(conversationId)).toBe(await id(ALICE));
    expect(during).toEqual(['ayse.yilmaz', 'ayse.yilmaz']);
    expect(app.studio.identity.actorOfTurn('run-does-not-exist')).toBeNull();
    const row = app.studio.database.sqlite
      .prepare('SELECT created_by, actor_user_id FROM conversations WHERE id = ?')
      .get(conversationId) as { created_by: string; actor_user_id: string };
    expect(row).toEqual({ created_by: await id(ALICE), actor_user_id: await id(ALICE) });
  });
});

describe('K-342: the person check follows the route, not the spelling of the path', () => {
  it('no spelling of an API path is served without a person', async () => {
    const { app } = await startApp({ config: POD });
    for (const url of [
      '/api/me',
      '/api/me/',
      '/api/me?x=/api/health',
      '/api/health/../me',
      '/api/skill-mode/../me',
      '/api/skill-mode/%2e%2e/me',
      '//api/me',
      '/API/me',
      '/api/conversations?limit=1',
    ]) {
      const res = await app.inject({ method: 'GET', url });
      // Either refused for lack of a person, or not an API route at all (no data).
      expect([401, 404], url).toContain(res.statusCode);
      expect(res.body, url).not.toContain('"mode"');
    }
    // The helper routes stay token-protected.
    const helper = await app.inject({ method: 'GET', url: '/api/skill-mode/jira/ABC-1' });
    expect(helper.statusCode).toBe(403);
    const knowledge = await app.inject({
      method: 'GET',
      url: '/api/skill-mode/knowledge/v1/default/banks',
    });
    expect(knowledge.statusCode).toBe(403);
  });
});
