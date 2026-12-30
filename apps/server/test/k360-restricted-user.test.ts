/**
 * K-360 (local, personal MCP keys): an ordinary user (`x-studio-delegate-role: user`, registered
 * with an invite code) reaches only what Studio's MCP server needs for running tests, and only
 * their own conversations, runs and questions. A personal key without the role, the shared
 * token and the web app keep full access.
 */
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { chat, rid } from './chat-helpers.ts';
import { waitFor } from './helpers.ts';

const SECRET = 'bir-test-ortak-sirri-0123456789';
const LOCAL = { delegateSecret: SECRET };
const as = (user: string, role?: string) => ({
  'x-studio-delegate-secret': SECRET,
  'x-studio-delegate-user': user,
  ...(role ? { 'x-studio-delegate-role': role } : {}),
});
const USER_A = as('ayse@example.test', 'user');
const USER_B = as('bora@example.test', 'user');
const ADMIN = as('sahip@example.test');

async function world() {
  const built = await chat({ config: LOCAL });
  built.provider.script = async function* () {
    yield { type: 'text', text: 'tamam' };
    yield { type: 'done', stopReason: 'end_turn', usage: null };
  };
  const { app } = built;
  const call = (method: string, url: string, headers: Record<string, string>, payload?: object) =>
    app.inject({
      method: method as 'GET',
      url,
      headers: { ...headers, ...(payload ? { 'content-type': 'application/json' } : {}) },
      ...(payload ? { payload } : {}),
    });
  const start = async (headers: Record<string, string>): Promise<string> => {
    const created = await call('POST', '/api/conversations', headers, {
      text: 'merhaba',
      clientRequestId: rid(),
    });
    expect(created.statusCode, created.body).toBe(202);
    const id = created.json().conversation.id as string;
    await waitFor(
      () =>
        app.studio.stores.conversations.getConversation(id)!.conversation.activeMessageId === null,
    );
    return id;
  };
  return { app, call, start };
}

describe('K-360: what an ordinary user may reach', () => {
  it('runs and reads their own conversation; settings and everything else are refused', async () => {
    const { app, call, start } = await world();
    const mine = await start(USER_A);
    for (const [method, url] of [
      ['GET', '/api/me'],
      ['GET', '/api/health'],
      ['GET', '/api/environments'],
      ['GET', '/api/agents'],
      ['GET', `/api/conversations/${mine}`],
      ['GET', `/api/conversations/${mine}/workspace`],
      ['GET', `/api/test-runs?conversationId=${mine}`],
    ] as const)
      expect((await call(method, url, USER_A)).statusCode, `${method} ${url}`).toBe(200);

    const before = app.studio.stores.conversations.getConversation(mine)!.conversation.title;
    for (const [method, url, payload] of [
      ['GET', '/api/conversations', undefined],
      ['GET', '/api/test-runs', undefined],
      ['GET', '/api/preferences', undefined],
      ['GET', '/api/providers', undefined],
      ['GET', '/api/skills', undefined],
      ['GET', '/api/knowledge/settings', undefined],
      ['PUT', '/api/knowledge/settings', { enabled: false }],
      ['POST', '/api/environments', { name: 'x', baseUrl: 'https://x.invalid', kind: 'test' }],
      ['PATCH', `/api/conversations/${mine}`, { title: 'değişti' }],
      ['DELETE', `/api/conversations/${mine}`, undefined],
      ['GET', '/api/agent-runs', undefined],
      ['GET', '/api/events', undefined],
    ] as const) {
      const res = await call(method, url, USER_A, payload);
      expect([403, 404], `${method} ${url} → ${res.statusCode}`).toContain(res.statusCode);
    }
    expect(app.studio.stores.conversations.getConversation(mine)!.conversation.title).toBe(before);
    // Knowledge settings are a setting, with the conversation too.
    const withKnowledge = await call('POST', '/api/conversations', USER_A, {
      text: 'merhaba',
      clientRequestId: rid(),
      knowledge: { enabled: false },
    });
    expect(withKnowledge.statusCode).toBe(403);
  });

  it('somebody else’s conversation, run and question do not exist for them', async () => {
    const { app, call, start } = await world();
    const mine = await start(USER_A);
    const theirs = await start(USER_B);
    const machine = await start({});
    const sqlite = app.studio.database.sqlite;
    const now = new Date().toISOString();
    const question = (conversationId: string): string => {
      const id = randomUUID();
      sqlite
        .prepare(
          `INSERT INTO agent_questions (id, conversation_id, message_id, agent_id, questions_json, status, created_at)
           VALUES (?, ?, 'm', 'qa-orchestrator', '[]', 'open', ?)`,
        )
        .run(id, conversationId, now);
      return id;
    };
    const myQuestion = question(mine);
    const theirQuestion = question(theirs);

    for (const other of [theirs, machine, randomUUID()]) {
      for (const [method, url, payload] of [
        ['GET', `/api/conversations/${other}`, undefined],
        ['GET', `/api/conversations/${other}/workspace`, undefined],
        ['GET', `/api/test-runs?conversationId=${other}`, undefined],
        ['POST', `/api/conversations/${other}/messages`, { text: 'x', clientRequestId: rid() }],
        ['POST', `/api/conversations/${other}/cancel`, undefined],
      ] as const)
        expect((await call(method, url, USER_A, payload)).statusCode, `${method} ${url}`).toBe(404);
    }
    expect((await call('GET', `/api/questions/${theirQuestion}`, USER_A)).statusCode).toBe(404);
    expect(
      (await call('POST', `/api/questions/${theirQuestion}/answer`, USER_A, { answers: [] }))
        .statusCode,
    ).toBe(404);
    expect((await call('GET', `/api/test-runs/${randomUUID()}`, USER_A)).statusCode).toBe(404);
    // Their own question passes the gate (whatever the route then says about its content).
    expect((await call('GET', `/api/questions/${myQuestion}`, USER_A)).statusCode).not.toBe(404);
    // Ownership follows the creator, not the last sender.
    const store = app.studio.ownership;
    const userA = (await call('GET', '/api/me', USER_A)).json().identity.user.id as string;
    expect(store.owns(userA, 'conversation', mine)).toBe(true);
    expect(store.owns(userA, 'conversation', theirs)).toBe(false);
    expect(store.owns(userA, 'question', myQuestion)).toBe(true);
    expect(store.owns(userA, 'run', randomUUID())).toBe(false);
  });

  it('K-387: reads the report data of their own run, not of somebody else’s', async () => {
    const { app, call, start } = await world();
    const mine = await start(USER_A);
    const theirs = await start(USER_B);
    const run = (conversationId: string): string => {
      const id = randomUUID();
      app.studio.database.sqlite
        .prepare(
          `INSERT INTO test_runs (id, conversation_id, title, task, mode, state, result, agents_json,
             skills_json, environment_json, browser_json, limits_json, created_at, finished_at)
           VALUES (?, ?, 'Koşu', '', 'agent', 'completed', 'passed', '[]', '[]', ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          conversationId,
          JSON.stringify({
            id: 'env-1',
            name: 'Mağaza',
            baseUrl: 'http://shop.test',
            extraOrigins: [],
            kind: 'test',
            allowWrites: false,
          }),
          JSON.stringify({
            engine: 'chromium',
            headless: true,
            viewport: { width: 1280, height: 720 },
            mobile: false,
            trace: false,
          }),
          JSON.stringify({ maxDurationMs: 60_000, maxSteps: 10, maxEvidenceBytes: 1000 }),
          new Date().toISOString(),
          new Date().toISOString(),
        );
      return id;
    };
    const own = run(mine);
    const other = run(theirs);
    const status = async (url: string, headers = USER_A): Promise<number> =>
      (await call('GET', url, headers)).statusCode;
    const report = await call('GET', `/api/test-runs/${own}/report.json`, USER_A);
    expect(report.statusCode, report.body).toBe(200);
    expect(report.json().failureSummaryText).toContain('Koşu');
    expect(await status(`/api/test-runs/${other}/report.json`)).toBe(404);
    // The web app's report, the file and the model's telling of it stay with full access.
    for (const rest of ['report', 'report.html', 'report/narrative'])
      expect([403, 404], rest).toContain(await status(`/api/test-runs/${own}/${rest}`));
    expect(await status(`/api/test-runs/${own}/report.json`, ADMIN)).toBe(200);
  });

  it('a personal key without the role, and a request that names nobody, keep full access', async () => {
    const { call, start } = await world();
    const theirs = await start(USER_A);
    for (const headers of [ADMIN, as('sahip@example.test', 'admin'), {}]) {
      expect((await call('GET', '/api/conversations', headers)).statusCode).toBe(200);
      expect((await call('GET', `/api/conversations/${theirs}`, headers)).statusCode).toBe(200);
      expect((await call('GET', '/api/providers', headers)).statusCode).toBe(200);
    }
    // The role is believed only with the shared secret.
    const forged = await call('GET', '/api/me', {
      'x-studio-delegate-secret': 'yanlis-bir-ortak-sir-0123456789',
      'x-studio-delegate-user': 'ayse@example.test',
      'x-studio-delegate-role': 'user',
    });
    expect(forged.statusCode).toBe(401);
  });
});
