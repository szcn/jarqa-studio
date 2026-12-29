/**
 * K-358 (local, personal MCP keys): Studio's own MCP server names the person a request is for
 * (`STUDIO_MCP_IDENTITY_SECRET`). That person's work runs with their own Claude token; a request
 * that names nobody is the machine's own, as before. A token Claude refuses is not stored.
 * The Agent SDK's `query` is replaced by a script; no process starts.
 */
import { chmodSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type * as Sdk from '@anthropic-ai/claude-agent-sdk';
import { loadConfig } from '../src/config.ts';
import { ClaudeAccounts } from '../src/identity/claude-accounts.ts';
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

const { ClaudeCodeProvider } = await import('../src/providers/claude-code.ts');

// Synthetic values in the shapes the real ones have.
const TOKEN = `sk-ant-oat01-${'SenteticJeton_'.repeat(4)}abc`;
const SECRET = 'bir-test-ortak-sirri-0123456789';
const LOCAL = { delegateSecret: SECRET };
const as = (user: string, secret = SECRET) => ({
  'x-studio-delegate-secret': secret,
  'x-studio-delegate-user': user,
});
const ALICE = as('ayse.yilmaz@example.test');
const BOB = as('bora@example.test');

describe('K-358: configuration', () => {
  it('the delegate secret is at least 16 characters (K-371: read in a pod too)', () => {
    expect(loadConfig({}).delegateSecret).toBeUndefined();
    expect(loadConfig({ STUDIO_MCP_IDENTITY_SECRET: SECRET }).delegateSecret).toBe(SECRET);
    expect(() => loadConfig({ STUDIO_MCP_IDENTITY_SECRET: 'kisa' })).toThrow();
    expect(
      loadConfig({ STUDIO_DEPLOYMENT: 'pod', STUDIO_MCP_IDENTITY_SECRET: SECRET }).delegateSecret,
    ).toBe(SECRET);
  });
});

describe('K-358: who a local request is for', () => {
  it('nobody without the headers; the named person with them; never on a wrong secret', async () => {
    const { app } = await startApp({ config: LOCAL });
    const plain = (await app.inject({ method: 'GET', url: '/api/me' })).json();
    expect(plain.mode).toBe('local');
    expect(plain.identity).toEqual({ required: false, present: false, user: null });
    expect(plain.provider).toEqual({ tokenRequired: false, tokenPresent: false, account: null });
    expect((await app.inject({ method: 'GET', url: '/api/me/claude-account' })).statusCode).toBe(
      404,
    );

    const alice = (await app.inject({ method: 'GET', url: '/api/me', headers: ALICE })).json();
    expect(alice.mode).toBe('local');
    expect(alice.identity.present).toBe(true);
    expect(alice.identity.user.name).toBe('ayse.yilmaz');
    expect(alice.provider).toMatchObject({ tokenRequired: true, tokenPresent: false });
    expect(alice.provider.account.state).toBe('absent');

    for (const headers of [
      as('ayse.yilmaz@example.test', 'yanlis-bir-ortak-sir-0123456789'),
      { 'x-studio-delegate-user': 'ayse.yilmaz@example.test' },
      { 'x-studio-delegate-secret': SECRET },
      as('a b'),
    ]) {
      const refused = await app.inject({ method: 'GET', url: '/api/me', headers });
      expect(refused.statusCode).toBe(401);
      expect(refused.body).not.toContain(SECRET);
    }
  });

  it('without the setting the headers are not believed', async () => {
    const { app } = await startApp();
    const me = (await app.inject({ method: 'GET', url: '/api/me', headers: ALICE })).json();
    expect(me.identity.present).toBe(false);
    expect(
      (await app.inject({ method: 'GET', url: '/api/me/claude-account', headers: ALICE }))
        .statusCode,
    ).toBe(404);
  });

  it('each person saves and removes their own account; the token is in no answer or table', async () => {
    const { app, dataDir } = await startApp({ config: LOCAL });
    const put = (headers: object, token: string) =>
      app.inject({
        method: 'PUT',
        url: '/api/me/claude-account',
        headers: { ...headers, 'content-type': 'application/json' },
        payload: { token },
      });
    const saved = await put(ALICE, TOKEN);
    expect(saved.statusCode, saved.body).toBe(200);
    expect(saved.json().state).toBe('connected');
    expect(saved.body).not.toContain(TOKEN);
    const bob = (await app.inject({ method: 'GET', url: '/api/me', headers: BOB })).json();
    expect(bob.provider.tokenPresent).toBe(false);
    expect(readFileSync(path.join(dataDir, 'studio.db')).includes(TOKEN)).toBe(false);
    // The machine's own request still has no personal account.
    expect((await put({}, TOKEN)).statusCode).toBe(404);
    const removed = await app.inject({
      method: 'DELETE',
      url: '/api/me/claude-account',
      headers: ALICE,
    });
    expect(removed.statusCode).toBe(204);
  });

  it('a message nobody in particular sent takes the conversation back to the machine', async () => {
    const { chat, rid } = await import('./chat-helpers.ts');
    const { waitFor } = await import('./helpers.ts');
    const { app, provider } = await chat({ config: LOCAL });
    provider.script = async function* () {
      yield { type: 'text', text: 'tamam' };
      yield { type: 'done', stopReason: 'end_turn', usage: null };
    };
    const send = (url: string, headers: Record<string, string>) =>
      app.inject({
        method: 'POST',
        url,
        headers: { ...headers, 'content-type': 'application/json' },
        payload: { text: 'merhaba', clientRequestId: rid() },
      });
    const created = await send('/api/conversations', ALICE);
    expect(created.statusCode, created.body).toBe(202);
    const conversationId = created.json().conversation.id as string;
    const idle = () =>
      app.studio.stores.conversations.getConversation(conversationId)!.conversation
        .activeMessageId === null;
    await waitFor(idle);
    const alice = (await app.inject({ method: 'GET', url: '/api/me', headers: ALICE })).json();
    expect(app.studio.identity.actorOfTurn(conversationId)).toBe(alice.identity.user.id);

    const second = await send(`/api/conversations/${conversationId}/messages`, {});
    expect(second.statusCode, second.body).toBe(202);
    await waitFor(idle);
    expect(app.studio.identity.actorOfTurn(conversationId)).toBeNull();
  });
});

describe('K-358: a token Claude refuses is not stored', () => {
  it('rejected refuses the save; unknown stores it', async () => {
    const { app } = await startApp({ config: LOCAL });
    const { MemoryJiraSecrets } = await import('../../../tests/fixtures/jira-mock/secrets.ts');
    const secrets = new MemoryJiraSecrets();
    let verdict: 'ok' | 'rejected' | 'unknown' = 'rejected';
    const asked: string[] = [];
    const accounts = new ClaudeAccounts({
      store: app.studio.identity,
      secrets,
      verify: async (token) => {
        asked.push(token);
        return verdict;
      },
    });
    const user = app.studio.identity.resolve('deneme@example.test')!;
    const refused = await accounts.save(user.id, { token: TOKEN }).catch((err: unknown) => err);
    expect(JSON.stringify((refused as { details?: unknown }).details)).toContain('rejected');
    expect(String((refused as Error).message)).not.toContain(TOKEN);
    expect((await accounts.status(user.id)).state).toBe('absent');
    expect('missing' in (await accounts.tokenOf(user.id))).toBe(true);
    // Format refusals never reach Claude.
    await accounts.save(user.id, { token: 'sk-ant-api03-' + 'x'.repeat(40) }).catch(() => {});
    expect(asked).toEqual([TOKEN]);

    verdict = 'unknown';
    expect((await accounts.save(user.id, { token: TOKEN })).state).toBe('connected');
    verdict = 'ok';
    expect((await accounts.save(user.id, { token: TOKEN })).state).toBe('connected');
  });
});

describe('K-358: the provider', () => {
  function fake(): string {
    const dir = tempDir('studio-k358-');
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
  const success = {
    type: 'result',
    subtype: 'success',
    is_error: false,
    stop_reason: 'end_turn',
    result: 'ok',
    session_id: 's1',
    usage: { input_tokens: 1, output_tokens: 1 },
  };
  const make = (executable: string) =>
    new ClaudeCodeProvider({
      workDir: path.join(path.dirname(executable), 'chat'),
      appVersion: '0.0.0-test',
      executablePath: executable,
      env: { PATH: '/usr/bin:/bin' },
      accounts: {
        machineDiscovery: true,
        forTurn: async (conversationId) =>
          conversationId === 'c-alice'
            ? { token: TOKEN, userId: 'u-alice' }
            : conversationId === 'c-bob'
              ? { missing: 'Claude hesabın tanımlı değil.' }
              : { machine: true },
        forDiscovery: async () => null,
        used: () => {},
        rejected: () => {},
      },
    });

  it('a turn of nobody runs with the machine’s sign-in; a person’s with theirs, or not at all', async () => {
    const seen: Record<string, string>[] = [];
    sdk.play = async function* (options) {
      seen.push(options.env as Record<string, string>);
      yield success;
    };
    const provider = make(fake());
    expect((await collect(provider.stream(turn('c-machine')))).at(-1)!.type).toBe('done');
    expect('CLAUDE_CODE_OAUTH_TOKEN' in seen[0]!).toBe(false);
    await collect(provider.stream(turn('c-alice')));
    expect(seen[1]!.CLAUDE_CODE_OAUTH_TOKEN).toBe(TOKEN);
    // A person without an account does not fall back to the machine's sign-in.
    const refused = await collect(provider.stream(turn('c-bob')));
    expect(seen).toHaveLength(2);
    expect(refused[0]).toMatchObject({ type: 'error', error: { code: 'authentication_required' } });
  });

  it('probeToken: one short call with that token; rejected only when Claude refuses it', async () => {
    const seen: Record<string, unknown>[] = [];
    const provider = make(fake());
    sdk.play = async function* (options) {
      seen.push(options);
      yield success;
    };
    expect(await provider.probeToken(TOKEN)).toBe('ok');
    expect((seen[0]!.env as Record<string, string>).CLAUDE_CODE_OAUTH_TOKEN).toBe(TOKEN);
    expect(seen[0]).toMatchObject({ persistSession: false, maxTurns: 1, tools: [] });

    sdk.play = async function* () {
      yield { type: 'assistant', error: 'authentication_failed', message: { content: [] } };
    };
    expect(await provider.probeToken(TOKEN)).toBe('rejected');
    sdk.play = async function* () {
      yield { type: 'assistant', error: 'rate_limit', message: { content: [] } };
    };
    expect(await provider.probeToken(TOKEN)).toBe('unknown');
    // eslint-disable-next-line require-yield
    sdk.play = async function* () {
      throw new Error('spawn ENOTCONN');
    };
    expect(await provider.probeToken(TOKEN)).toBe('unknown');
  });
});
