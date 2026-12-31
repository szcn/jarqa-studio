/**
 * K-373 (shared installation, the owner's decision of 29.12.2026): everybody sees only their own
 * conversations and what comes of them. A conversation nobody owns (from before sign-in existed)
 * is shown to nobody and is not deleted. Locally nothing changes. Synthetic data only.
 */
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { AppBuildsOverview, EVENTS_WS_PATH } from '@studio/contracts';
import type { ServerMessage } from '@studio/contracts';
import { loadConfig } from '../src/config.ts';
import { isClassifiedRoute, Ownership, ROUTE_SCOPES } from '../src/identity/ownership.ts';
import { definitionFile } from './app-build-helpers.ts';
import { chat, rid } from './chat-helpers.ts';
import { listen, onCleanup, waitFor } from './helpers.ts';

const SECRET = 'kume-mcp-ortak-sirri-0123456789';
const INGRESS = '10.42.0.17';
const AYSE = 'ayse@example.test';
const BORA = 'bora@example.test';
const ADMIN = 'sahip@example.test';
type Who = { headers: Record<string, string>; remoteAddress?: string };
/** Through the company sign-in (the ingress). */
const web = (email: string): Who => ({
  headers: { 'x-forwarded-email': email },
  remoteAddress: INGRESS,
});
/** Through Studio's own MCP server, a container of the same pod (K-371). */
const mcp = (email: string, role?: string): Who => ({
  headers: {
    'x-studio-delegate-secret': SECRET,
    'x-studio-delegate-user': email,
    ...(role ? { 'x-studio-delegate-role': role } : {}),
  },
});
const SERVICE: Who = { headers: { 'x-studio-delegate-service': SECRET } };

async function world(pod = true, admins: string[] = [], mobileBuilds = false) {
  const built = await chat({
    ...(mobileBuilds ? { appBuildAdb: null } : {}),
    config: {
      ...(mobileBuilds
        ? {
            appBuilds: {
              file: definitionFile(),
              testMode: true,
              // Nothing listens here: these tests only read records.
              apiBase: 'http://127.0.0.1:9',
              cacheMaxBytes: 1e9,
              cacheMaxAgeMs: 1e9,
            },
          }
        : {}),
      ...(pod
        ? {
            deployment: 'pod' as const,
            identityHeader: 'x-forwarded-email',
            ...(admins.length > 0 ? { admins } : {}),
          }
        : {}),
      delegateSecret: SECRET,
    },
  });
  built.provider.script = async function* () {
    yield { type: 'text', text: 'tamam' };
    yield { type: 'done', stopReason: 'end_turn', usage: null };
  };
  const { app } = built;
  const sqlite = app.studio.database.sqlite;
  const call = (method: string, url: string, who: Who, payload?: object) =>
    app.inject({
      method: method as 'GET',
      url,
      headers: { ...who.headers, ...(payload ? { 'content-type': 'application/json' } : {}) },
      ...(who.remoteAddress !== undefined ? { remoteAddress: who.remoteAddress } : {}),
      ...(payload ? { payload } : {}),
    });
  const start = async (who: Who): Promise<string> => {
    const created = await call('POST', '/api/conversations', who, {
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
  const userId = async (who: Who): Promise<string> =>
    (await call('GET', '/api/me', who)).json().identity.user.id as string;
  const now = new Date().toISOString();
  const seed = {
    run(conversationId: string | null, agentRunId: string | null = null): string {
      const id = randomUUID();
      sqlite
        .prepare(
          `INSERT INTO test_runs (id, conversation_id, agent_run_id, title, task, mode, state,
             environment_json, browser_json, limits_json, created_at)
           VALUES (?, ?, ?, 'Koşu', 'görev', 'agent', 'completed', '{}', '{}', '{}', ?)`,
        )
        .run(id, conversationId, agentRunId, now);
      return id;
    },
    evidence(runId: string): string {
      const id = randomUUID();
      sqlite
        .prepare(
          `INSERT INTO evidence (id, run_id, case_id, step_id, agent_id, type, title, media_type,
             size_bytes, sha256, relative_path, missing, sensitive, metadata_json, created_at)
           VALUES (?, ?, NULL, NULL, NULL, 'log', 'kanıt', 'text/plain', 1, ?, 'yok.txt', 0, 0, '{}', ?)`,
        )
        .run(id, runId, '0'.repeat(64), now);
      return id;
    },
    question(conversationId: string): string {
      const id = randomUUID();
      sqlite
        .prepare(
          `INSERT INTO agent_questions (id, conversation_id, message_id, agent_id, questions_json, status, created_at)
           VALUES (?, ?, 'm', 'qa-orchestrator', '[]', 'open', ?)`,
        )
        .run(id, conversationId, now);
      return id;
    },
    agentRun(conversationId: string | null, createdBy: string | null = null): string {
      const id = randomUUID();
      sqlite
        .prepare(
          `INSERT INTO agent_runs (id, agent_id, agent_name, agent_revision, conversation_id, task_type,
             input, status, provider_kind, started_at, created_by)
           VALUES (?, 'ui-test-expert', 'UI uzmanı', 1, ?, 'chat', '', 'completed', 'claude-local', ?, ?)`,
        )
        .run(id, conversationId, now, createdBy);
      return id;
    },
    appBuild(conversationId: string | null, agentRunId = 'yok', at = now): string {
      const id = randomUUID();
      sqlite
        .prepare(
          `INSERT INTO app_builds (id, issue_key, state, agent_run_id, conversation_id, started_at)
           VALUES (?, 'XYZ-1', 'finished', ?, ?, ?)`,
        )
        .run(id, agentRunId, conversationId, at);
      return id;
    },
    draft(conversationId: string): string {
      const id = randomUUID();
      sqlite
        .prepare(
          `INSERT INTO workspace_drafts (id, conversation_id, kind, name, title, content, previous_content,
             issues_json, valid, status, iteration, updated_at)
           VALUES (?, ?, 'skill', 'giris-denetimi', 'Giriş', 'içerik', '', '[]', 1, 'draft', 1, ?)`,
        )
        .run(id, conversationId, now);
      return id;
    },
    /** A conversation from before sign-in existed: nobody's. */
    async unowned(): Promise<string> {
      const id = await start(web('eski@example.test'));
      sqlite.prepare('UPDATE conversations SET created_by = NULL WHERE id = ?').run(id);
      return id;
    },
  };
  const ownerOf = (id: string): string | null =>
    (
      sqlite.prepare('SELECT created_by AS owner FROM conversations WHERE id = ?').get(id) as {
        owner: string | null;
      }
    ).owner;
  const listed = async (who: Who): Promise<string[]> => {
    const res = await call('GET', '/api/conversations', who);
    expect(res.statusCode, res.body).toBe(200);
    return (res.json().items as Array<{ id: string }>).map((item) => item.id);
  };
  return { app, built, sqlite, call, start, seed, userId, ownerOf, listed };
}

describe('K-373: a conversation is its creator’s, from the start', () => {
  it('the list shows only one’s own; nobody’s is shown to nobody and stays stored', async () => {
    const w = await world();
    const mine = await w.start(web(AYSE));
    const theirs = await w.start(web(BORA));
    const old = await w.seed.unowned();
    expect(w.ownerOf(mine)).toBe(await w.userId(web(AYSE)));
    expect((await w.listed(web(AYSE))).sort()).toEqual([mine]);
    expect((await w.listed(web(BORA))).sort()).toEqual([theirs]);
    expect(await w.listed(web('yeni@example.test'))).toEqual([]);
    // Not deleted: all three rows are still there.
    expect(
      (w.sqlite.prepare('SELECT count(*) AS n FROM conversations').get() as { n: number }).n,
    ).toBe(3);
    expect(w.ownerOf(old)).toBeNull();
  });

  it('owned when created, before the first turn has run', async () => {
    const w = await world();
    let release = (): void => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    w.built.provider.script = async function* () {
      await held;
      yield { type: 'done', stopReason: 'end_turn', usage: null };
    };
    const created = await w.call('POST', '/api/conversations', web(AYSE), {
      text: 'merhaba',
      clientRequestId: rid(),
    });
    const id = created.json().conversation.id as string;
    expect(w.ownerOf(id)).toBe(await w.userId(web(AYSE)));
    expect(await w.listed(web(AYSE))).toEqual([id]);
    release();
  });

  it('nobody adopts a conversation that has no owner', async () => {
    const w = await world();
    const old = await w.seed.unowned();
    const res = await w.call('POST', `/api/conversations/${old}/messages`, web(AYSE), {
      text: 'benim olsun',
      clientRequestId: rid(),
    });
    expect(res.statusCode).toBe(404);
    expect(w.ownerOf(old)).toBeNull();
    // Through the MCP server neither.
    const viaMcp = await w.call('POST', `/api/conversations/${old}/messages`, mcp(AYSE), {
      text: 'benim olsun',
      clientRequestId: rid(),
    });
    expect(viaMcp.statusCode).toBe(404);
    expect(w.ownerOf(old)).toBeNull();
  });

  it('the person through the MCP server is the person of the web: one sees the other’s work', async () => {
    const w = await world();
    const viaMcp = await w.start(mcp(AYSE));
    const viaWeb = await w.start(web(AYSE));
    const asUser = await w.start(mcp(AYSE, 'user'));
    expect((await w.listed(web(AYSE))).sort()).toEqual([viaMcp, viaWeb, asUser].sort());
    expect((await w.listed(mcp(AYSE))).sort()).toEqual([viaMcp, viaWeb, asUser].sort());
    expect(await w.listed(web(BORA))).toEqual([]);
    // An ordinary user (K-360) still reaches only the test routes, and only their own.
    expect(
      (await w.call('GET', `/api/conversations/${viaWeb}`, mcp(AYSE, 'user'))).statusCode,
    ).toBe(200);
    expect((await w.call('GET', '/api/conversations', mcp(AYSE, 'user'))).statusCode).toBe(403);
  });
});

describe('K-373: somebody else’s work, and nobody’s, does not exist', () => {
  it('every way in answers 404; one’s own passes; nothing is changed', async () => {
    const w = await world();
    const ayse = await w.userId(web(AYSE));
    const mine = await w.start(web(AYSE));
    const theirs = await w.start(web(BORA));
    const old = await w.seed.unowned();
    const things = (conversationId: string) => {
      const run = w.seed.run(conversationId);
      return {
        conversation: conversationId,
        run,
        evidence: w.seed.evidence(run),
        question: w.seed.question(conversationId),
        agentRun: w.seed.agentRun(conversationId),
        draft: w.seed.draft(conversationId),
      };
    };
    const own = things(mine);
    const ways = (t: ReturnType<typeof things>): Array<[string, string, object?]> => [
      ['GET', `/api/conversations/${t.conversation}`],
      ['PATCH', `/api/conversations/${t.conversation}`, { title: 'değişti' }],
      ['DELETE', `/api/conversations/${t.conversation}`],
      ['GET', `/api/conversations/${t.conversation}/messages`],
      [
        'POST',
        `/api/conversations/${t.conversation}/messages`,
        { text: 'x', clientRequestId: rid() },
      ],
      ['POST', `/api/conversations/${t.conversation}/cancel`],
      ['GET', `/api/conversations/${t.conversation}/workspace`],
      ['GET', `/api/conversations/${t.conversation}/workspace-view`],
      ['GET', `/api/conversations/${t.conversation}/graphs`],
      ['GET', `/api/conversations/${t.conversation}/compositions`],
      ['GET', `/api/conversations/${t.conversation}/jira`],
      ['PUT', `/api/conversations/${t.conversation}/agent`, { agentId: null }],
      ['GET', `/api/knowledge/conversations/${t.conversation}`],
      ['GET', `/api/drafts/conv-${t.conversation}`],
      ['PUT', `/api/drafts/conv-${t.conversation}`, { text: 'x' }],
      // Indirect: lists and totals narrowed by somebody else's conversation.
      ['GET', `/api/test-runs?conversationId=${t.conversation}`],
      ['GET', `/api/agent-runs?conversationId=${t.conversation}`],
      ['GET', `/api/knowledge/usage?conversationId=${t.conversation}`],
      ['GET', `/api/knowledge/usage?agentRunId=${t.agentRun}`],
      ['GET', `/api/event-log?scope=conversation&id=${t.conversation}`],
      ['GET', `/api/event-log?scope=run&id=${t.run}`],
      ['GET', `/api/event-log?scope=agent-run&id=${t.agentRun}`],
      [
        'POST',
        '/api/orchestration/select',
        { task: 'giriş testi', conversationId: t.conversation },
      ],
      // Runs and what a run holds.
      ['GET', `/api/test-runs/${t.run}`],
      ['GET', `/api/test-runs/${t.run}/steps`],
      ['GET', `/api/test-runs/${t.run}/assertions`],
      ['GET', `/api/test-runs/${t.run}/evidence`],
      ['GET', `/api/test-runs/${t.run}/summary`],
      ['GET', `/api/test-runs/${t.run}/frame`],
      ['GET', `/api/test-runs/${t.run}/report`],
      ['GET', `/api/test-runs/${t.run}/report.json`],
      ['GET', `/api/test-runs/${t.run}/report.html`],
      ['GET', `/api/test-runs/${t.run}/snapshot`],
      ['GET', `/api/test-runs/${t.run}/report/narrative`],
      ['GET', `/api/test-runs/${t.run}/rerun-plan`],
      ['GET', `/api/test-runs/${t.run}/reviews`],
      ['GET', `/api/test-runs/${t.run}/instructions`],
      ['GET', `/api/test-runs/${t.run}/jira`],
      ['GET', `/api/test-runs/${own.run}/compare/${t.run}`],
      ['POST', `/api/test-runs/${t.run}/stop`],
      ['POST', `/api/test-runs/${t.run}/rerun`, {}],
      ['POST', '/api/jira/defect-drafts', { runId: t.run, caseId: randomUUID() }],
      ['GET', `/api/jira/defect-drafts?runId=${t.run}`],
      // By the id of the thing itself.
      ['GET', `/api/evidence/${t.evidence}`],
      ['GET', `/api/evidence/${t.evidence}/content`],
      ['GET', `/api/questions/${t.question}`],
      ['POST', `/api/questions/${t.question}/answer`, { answers: [] }],
      ['POST', `/api/questions/${t.question}/dismiss`],
      ['GET', `/api/agent-runs/${t.agentRun}`],
      ['POST', `/api/agent-runs/${t.agentRun}/cancel`],
      ['GET', `/api/workspace-drafts/${t.draft}`],
      ['GET', `/api/workspace-drafts/${t.draft}/revisions`],
      ['PUT', `/api/workspace-drafts/${t.draft}`, { content: 'x' }],
      ['POST', `/api/workspace-drafts/${t.draft}/discard`],
      ['GET', `/api/knowledge/trace/scenario?draftId=${t.draft}&scenarioId=S1`],
    ];
    const before = w.sqlite
      .prepare('SELECT id, title, created_by FROM conversations ORDER BY id')
      .all();
    for (const other of [things(theirs), things(old)]) {
      for (const [method, url, payload] of ways(other)) {
        for (const who of [web(AYSE), mcp(AYSE)]) {
          const res = await w.call(method, url, who, payload);
          expect(res.statusCode, `${method} ${url}`).toBe(404);
        }
      }
    }
    // The same ways, one's own: the gate lets every one through (whatever the route then says
    // about content this test did not build).
    const draftOfMine = w.seed.draft(mine);
    for (const [method, url, payload] of ways({ ...own, draft: draftOfMine })) {
      if (method === 'DELETE' || url.endsWith('/discard') || url.includes('/compare/')) continue;
      const res = await w.call(method, url, web(AYSE), payload);
      const gate = res.statusCode === 404 && res.json().message === 'Not found';
      expect(gate, `${method} ${url} → ${res.statusCode} ${res.body.slice(0, 120)}`).toBe(false);
    }
    // Nothing of anybody else's changed, and nothing was deleted.
    const after = w.sqlite
      .prepare('SELECT id, title, created_by FROM conversations ORDER BY id')
      .all() as Array<{ id: string; title: string; created_by: string | null }>;
    for (const row of before as typeof after)
      if (row.id !== mine) expect(after.find((r) => r.id === row.id)).toEqual(row);
    expect(ayse).toBeTruthy();
  });

  it('lists and totals count only one’s own runs', async () => {
    const w = await world();
    const ayse = await w.userId(web(AYSE));
    const bora = await w.userId(web(BORA));
    const mine = await w.start(web(AYSE));
    const theirs = await w.start(web(BORA));
    const old = await w.seed.unowned();
    const myRun = w.seed.run(mine);
    w.seed.run(theirs);
    w.seed.run(old);
    // A run whose conversation was deleted is nobody's.
    w.seed.run(null);
    // A trial from the Agents page has no conversation: it is its starter's, and so is its run.
    const myTrial = w.seed.agentRun(null, ayse);
    const theirTrial = w.seed.agentRun(null, bora);
    w.seed.agentRun(null, null);
    const myTrialRun = w.seed.run(null, myTrial);
    w.seed.run(null, theirTrial);
    const inMine = w.seed.agentRun(mine);
    w.seed.agentRun(theirs);

    const agentRuns = await w.call('GET', '/api/agent-runs', web(AYSE));
    expect(agentRuns.statusCode, agentRuns.body).toBe(200);
    const mineOnly = (
      agentRuns.json().items as Array<{ id: string; conversationId: string | null }>
    )
      .filter((r) => r.conversationId === null || r.conversationId === mine)
      .map((r) => r.id);
    expect((agentRuns.json().items as unknown[]).length).toBe(mineOnly.length);
    expect(mineOnly).toEqual(expect.arrayContaining([myTrial, inMine]));
    expect(mineOnly).not.toContain(theirTrial);
    expect((await w.call('GET', `/api/agent-runs/${myTrial}`, web(AYSE))).statusCode).toBe(200);
    expect((await w.call('GET', `/api/agent-runs/${theirTrial}`, web(AYSE))).statusCode).toBe(404);

    const ownership = w.app.studio.ownership;
    expect(ownership.owns(ayse, 'run', myRun)).toBe(true);
    expect(ownership.owns(ayse, 'run', myTrialRun)).toBe(true);
    expect(ownership.owns(bora, 'run', myTrialRun)).toBe(false);
    const visible = w.sqlite
      .prepare(
        `SELECT id FROM test_runs t WHERE EXISTS (SELECT 1 FROM conversations c WHERE c.id = t.conversation_id AND c.created_by = ?)`,
      )
      .all(ayse) as Array<{ id: string }>;
    expect(visible.map((r) => r.id)).toEqual([myRun]);
    const facets = await w.call('GET', '/api/test-runs/facets', web(AYSE));
    expect(facets.statusCode, facets.body).toBe(200);
    expect(facets.json().totalRuns).toBe(2);
    expect(
      (await w.call('GET', '/api/test-runs/facets', web('yeni@example.test'))).json().totalRuns,
    ).toBe(0);
  });

  it('a page’s own composer draft is kept per person', async () => {
    const w = await world();
    const put = await w.call('PUT', '/api/drafts/new-conversation', web(AYSE), { text: 'yarım' });
    expect(put.statusCode, put.body).toBe(200);
    expect((await w.call('GET', '/api/drafts/new-conversation', web(AYSE))).json().text).toBe(
      'yarım',
    );
    expect((await w.call('GET', '/api/drafts/new-conversation', web(BORA))).json().text).toBe('');
    expect((await w.call('GET', '/api/drafts/new-conversation', mcp(AYSE))).json().text).toBe(
      'yarım',
    );
  });
});

describe('K-373: mobile builds (`app.acquire`)', () => {
  const listed = async (w: Awaited<ReturnType<typeof world>>, who: Who): Promise<string[]> => {
    const body = (await w.call('GET', '/api/app-builds', who)).json();
    return AppBuildsOverview.parse(body).items.map(({ id }) => id);
  };

  it('the list shows only one’s own records; an administrator sees everybody’s, nobody’s stays hidden', async () => {
    const w = await world(true, [ADMIN], true);
    const [mine, theirs] = [await w.start(web(AYSE)), await w.start(web(BORA))];
    const own = w.seed.appBuild(mine);
    const other = w.seed.appBuild(theirs);
    // Tried from the Agents page: the agent run knows whose it is, there is no conversation.
    const trial = w.seed.appBuild(null, w.seed.agentRun(null, await w.userId(web(AYSE))));
    w.seed.appBuild(await w.seed.unowned());
    w.seed.appBuild(null);
    expect(await listed(w, web(AYSE))).toEqual([trial, own]);
    expect(await listed(w, web(BORA))).toEqual([other]);
    expect(await listed(w, web(ADMIN))).toEqual([trial, other, own]);
  });

  it('many newer records of others do not push one’s own out of the list', async () => {
    const w = await world(true, [], true);
    const [mine, theirs] = [await w.start(web(AYSE)), await w.start(web(BORA))];
    const own = w.seed.appBuild(mine, 'yok', '2026-12-01T00:00:00.000Z');
    for (let i = 0; i < 120; i += 1) w.seed.appBuild(theirs);
    expect(await listed(w, web(AYSE))).toEqual([own]);
    expect((await listed(w, web(BORA))).length).toBeLessThanOrEqual(100);
  });

  it('locally the list is everybody’s', async () => {
    const w = await world(false, [], true);
    const id = w.seed.appBuild(null);
    expect(await listed(w, { headers: {} })).toEqual([id]);
  });

  it('an event is its owner’s, by the conversation or by the record', async () => {
    const w = await world(true, [], true);
    const { ownership } = w.app;
    const conversationId = await w.start(web(AYSE));
    const agentRunId = w.seed.agentRun(null, await w.userId(web(AYSE)));
    const [ayse, bora] = await Promise.all([w.userId(web(AYSE)), w.userId(web(BORA))]);
    const event = (sessionId: string | null, runId: string, appBuildId: string) =>
      w.app.studio.bus.publish({
        type: 'app.build.changed',
        sessionId,
        payload: {
          ...{ appBuildId, agentRunId: runId, conversationId: sessionId },
          ...{ state: 'finished', code: 'kuruldu' },
        },
      });
    for (const sent of [
      event(conversationId, 'yok', w.seed.appBuild(conversationId)),
      event(null, agentRunId, w.seed.appBuild(null, agentRunId)),
    ]) {
      expect(ownership.receives({ id: ayse, all: false }, sent, null)).toBe(true);
      expect(ownership.receives({ id: bora, all: false }, sent, null)).toBe(false);
      // Also when it was that person's request that led to it being published.
      expect(ownership.receives({ id: bora, all: false }, sent, bora)).toBe(false);
    }
  });
});

describe('K-373: a signed link still opens (K-371), and it is not a person', () => {
  it('Studio’s own MCP server reads what a link names, whoever owns it; it lists nothing', async () => {
    const w = await world();
    const theirs = await w.start(web(BORA));
    const old = await w.seed.unowned();
    for (const id of [theirs, old])
      expect((await w.call('GET', `/api/conversations/${id}`, SERVICE)).statusCode).toBe(200);
    expect((await w.call('GET', '/api/conversations', SERVICE)).statusCode).toBe(403);
  });
});

describe('K-373: the event stream carries only one’s own', () => {
  it('events and text deltas of a conversation reach its owner’s stream only; the installation’s reach all', async () => {
    const w = await world();
    const port = await listen(w.app);
    const open = (email: string): Promise<ServerMessage[]> =>
      new Promise((resolve, reject) => {
        const socket = new WebSocket(`ws://127.0.0.1:${port}${EVENTS_WS_PATH}`, {
          headers: { 'x-forwarded-email': email },
        });
        onCleanup(() => socket.terminate());
        const messages: ServerMessage[] = [];
        socket.on('message', (data) => messages.push(JSON.parse(String(data)) as ServerMessage));
        socket.once('error', reject);
        socket.once('open', () => resolve(messages));
      });
    const ayse = await open(AYSE);
    const bora = await open(BORA);
    await waitFor(() => ayse.length > 0 && bora.length > 0);
    const mine = await w.start(web(AYSE));
    const about = (messages: ServerMessage[], id: string): number =>
      messages.filter((m) => JSON.stringify(m).includes(id)).length;
    await waitFor(() => about(ayse, mine) > 2);
    expect(ayse.some((m) => m.kind === 'delta')).toBe(true);
    expect(about(bora, mine)).toBe(0);
    expect(bora.some((m) => m.kind === 'delta')).toBe(false);
    // What is about the installation reaches everybody.
    w.app.studio.bus.publish({
      type: 'skill.changed',
      payload: { name: 'giris-denetimi', revision: 2 },
    });
    await waitFor(() => about(ayse, 'giris-denetimi') === 1 && about(bora, 'giris-denetimi') === 1);
    // A later connection replays only one's own.
    const late = await open(BORA + '');
    expect(late).toBeDefined();
    const replayed = await new Promise<ServerMessage[]>((resolve, reject) => {
      const socket = new WebSocket(`ws://127.0.0.1:${port}${EVENTS_WS_PATH}?resumeFrom=0`, {
        headers: { 'x-forwarded-email': BORA },
      });
      onCleanup(() => socket.terminate());
      const messages: ServerMessage[] = [];
      socket.on('message', (data) => messages.push(JSON.parse(String(data)) as ServerMessage));
      socket.once('error', reject);
      socket.once('open', () => setTimeout(() => resolve(messages), 150));
    });
    expect(about(replayed, mine)).toBe(0);
    expect(about(replayed, 'giris-denetimi')).toBe(1);
  });
});

describe('K-373: every route says whose work it reaches', () => {
  it('no registered API route is missing from the table, and the table names no route that is gone', async () => {
    const { app } = await world();
    const registered = new Set(
      app.routePatterns
        .filter((route) => !route.startsWith('HEAD ') && !route.startsWith('OPTIONS '))
        .filter((route) => / \/api(\/|$)/.test(route))
        // Called by a run's own scripts with the run's token, not by a person.
        .filter((route) => !route.includes(' /api/skill-mode/')),
    );
    expect(registered.size).toBeGreaterThan(150);
    expect([...registered].filter((route) => !isClassifiedRoute(route)).sort()).toEqual([]);
    // Routes that exist only with a setting this app was not built with.
    const optional = (route: string): boolean => / \/api\/(devices|me\/mcp-key)/.test(route);
    expect(
      Object.keys(ROUTE_SCOPES)
        .filter((route) => !registered.has(route) && !optional(route))
        .sort(),
    ).toEqual([]);
  });

  it('a route nobody classified is refused on a shared installation, not served', async () => {
    const w = await world();
    w.app.get('/api/yeni-uc/:id', async () => ({ ok: true }));
    expect((await w.call('GET', `/api/yeni-uc/${randomUUID()}`, web(AYSE))).statusCode).toBe(403);
  });
});

describe('K-374: an administrator sees everybody’s work and changes only their own', () => {
  const things = (w: Awaited<ReturnType<typeof world>>, conversationId: string) => {
    const run = w.seed.run(conversationId);
    return {
      conversation: conversationId,
      run,
      evidence: w.seed.evidence(run),
      question: w.seed.question(conversationId),
      agentRun: w.seed.agentRun(conversationId),
      draft: w.seed.draft(conversationId),
    };
  };

  it('who is one: the people of STUDIO_ADMINS, by their sign-in, on the web only', async () => {
    const w = await world(true, [ADMIN]);
    const me = async (who: Who) => (await w.call('GET', '/api/me', who)).json().identity.user;
    expect((await me(web(ADMIN))).admin).toBe(true);
    // The sign-in is compared in lower case.
    expect((await me(web('Sahip@Example.test'))).admin).toBe(true);
    expect((await me(web(AYSE))).admin).toBeUndefined();
    // Through the MCP server the same person is an ordinary one (their own work only).
    expect((await me(mcp(ADMIN))).admin).toBeUndefined();
    expect((await me(mcp(ADMIN, 'user'))).admin).toBeUndefined();
    const theirs = await w.start(web(AYSE));
    expect(await w.listed(mcp(ADMIN))).toEqual([]);
    expect((await w.call('GET', `/api/conversations/${theirs}`, mcp(ADMIN))).statusCode).toBe(404);
    // Without the setting nobody is one.
    const none = await world();
    expect(
      (await none.call('GET', '/api/me', web(ADMIN))).json().identity.user.admin,
    ).toBeUndefined();
    const hidden = await none.start(web(AYSE));
    expect(await none.listed(web(ADMIN))).toEqual([]);
    expect((await none.call('GET', `/api/conversations/${hidden}`, web(ADMIN))).statusCode).toBe(
      404,
    );
  });

  it('the setting: lower case, no duplicates; a pod’s only; a bad entry stops the start', () => {
    const pod = { STUDIO_DEPLOYMENT: 'pod' };
    expect(
      loadConfig({
        ...pod,
        STUDIO_ADMINS: ' Sahip@Example.test, bora@example.test ,sahip@example.test,',
      }).admins,
    ).toEqual(['sahip@example.test', 'bora@example.test']);
    expect(loadConfig(pod).admins).toBeUndefined();
    expect(loadConfig({ ...pod, STUDIO_ADMINS: '' }).admins).toBeUndefined();
    expect(() => loadConfig({ STUDIO_ADMINS: 'sahip@example.test' })).toThrow(/STUDIO_ADMINS/);
    expect(() => loadConfig({ ...pod, STUDIO_ADMINS: 'sahip @example.test' })).toThrow(
      /STUDIO_ADMINS/,
    );
  });

  it('sees everybody’s conversations and runs, named by their owner; totals are everybody’s', async () => {
    const w = await world(true, [ADMIN]);
    const own = await w.start(web(ADMIN));
    const ofAyse = await w.start(web(AYSE));
    const ofBora = await w.start(web(BORA));
    const a = things(w, ofAyse);
    w.seed.run(ofBora);
    w.seed.run(own);
    const list = await w.call('GET', '/api/conversations', web(ADMIN));
    const owners = Object.fromEntries(
      (list.json().items as Array<{ id: string; owner?: { name: string } }>).map((item) => [
        item.id,
        item.owner?.name ?? null,
      ]),
    );
    expect(owners).toEqual({ [own]: null, [ofAyse]: 'ayse', [ofBora]: 'bora' });
    // An ordinary person's answers say nothing about owners.
    const plain = await w.call('GET', '/api/conversations', web(AYSE));
    expect(
      (plain.json().items as Array<{ owner?: unknown }>).every((i) => i.owner === undefined),
    ).toBe(true);
    const detail = await w.call('GET', `/api/conversations/${ofAyse}`, web(ADMIN));
    expect(detail.statusCode, detail.body).toBe(200);
    expect(detail.json().conversation.owner).toMatchObject({ name: 'ayse' });
    for (const url of [
      `/api/conversations/${ofAyse}/messages`,
      `/api/conversations/${ofAyse}/workspace`,
      `/api/test-runs?conversationId=${ofAyse}`,
      `/api/agent-runs?conversationId=${ofAyse}`,
      `/api/event-log?scope=conversation&id=${ofAyse}`,
      `/api/event-log?scope=run&id=${a.run}`,
      `/api/agent-runs/${a.agentRun}`,
      `/api/workspace-drafts/${a.draft}`,
    ]) {
      const res = await w.call('GET', url, web(ADMIN));
      expect(res.statusCode, `${url} ${res.body.slice(0, 120)}`).toBe(200);
    }
    for (const url of [
      `/api/test-runs/${a.run}`,
      `/api/test-runs/${a.run}/report`,
      `/api/evidence/${a.evidence}`,
      `/api/questions/${a.question}`,
    ]) {
      const res = await w.call('GET', url, web(ADMIN));
      const gate =
        res.statusCode === 403 ||
        (res.statusCode === 404 && res.json().error.message === 'Not found');
      expect(gate, `${url} → ${res.statusCode}`).toBe(false);
    }
    expect((await w.call('GET', '/api/test-runs/facets', web(ADMIN))).json().totalRuns).toBe(3);
    expect((await w.call('GET', '/api/test-runs/facets', web(AYSE))).json().totalRuns).toBe(1);
    const agentRuns = await w.call('GET', '/api/agent-runs', web(ADMIN));
    expect((agentRuns.json().items as Array<{ id: string }>).map((r) => r.id)).toContain(
      a.agentRun,
    );
  });

  it('changes nothing of anybody else’s: every write is refused and says why', async () => {
    const w = await world(true, [ADMIN]);
    const ofAyse = await w.start(web(AYSE));
    const a = things(w, ofAyse);
    const before = w.sqlite.prepare('SELECT * FROM conversations WHERE id = ?').get(ofAyse);
    for (const [method, url, payload] of [
      [
        'POST',
        `/api/conversations/${ofAyse}/messages`,
        { text: 'ben yazayım', clientRequestId: rid() },
      ],
      ['PATCH', `/api/conversations/${ofAyse}`, { title: 'değişti' }],
      ['DELETE', `/api/conversations/${ofAyse}`, undefined],
      ['POST', `/api/conversations/${ofAyse}/cancel`, undefined],
      ['PUT', `/api/conversations/${ofAyse}/agent`, { agentId: null }],
      ['POST', `/api/questions/${a.question}/answer`, { answers: [] }],
      ['POST', `/api/questions/${a.question}/dismiss`, undefined],
      ['POST', `/api/test-runs/${a.run}/stop`, undefined],
      ['POST', `/api/test-runs/${a.run}/rerun`, {}],
      ['POST', `/api/test-runs/${a.run}/report/narrative`, {}],
      ['POST', `/api/agent-runs/${a.agentRun}/cancel`, undefined],
      ['PUT', `/api/workspace-drafts/${a.draft}`, { content: 'x' }],
      ['POST', `/api/workspace-drafts/${a.draft}/discard`, undefined],
      ['POST', '/api/orchestration/select', { task: 'giriş testi', conversationId: ofAyse }],
      ['POST', '/api/jira/defect-drafts', { runId: a.run, caseId: randomUUID() }],
    ] as Array<[string, string, object | undefined]>) {
      const res = await w.call(method, url, web(ADMIN), payload);
      expect(res.statusCode, `${method} ${url}`).toBe(403);
      expect(res.json().error.message).toContain('yalnız görüntüleyebilirsin');
    }
    expect(w.sqlite.prepare('SELECT * FROM conversations WHERE id = ?').get(ofAyse)).toEqual(
      before,
    );
    // What somebody is typing is not shown, to an administrator neither.
    await w.call('PUT', `/api/drafts/conv-${ofAyse}`, web(AYSE), { text: 'yarım cümle' });
    const draft = await w.call('GET', `/api/drafts/conv-${ofAyse}`, web(ADMIN));
    expect(draft.statusCode).toBe(200);
    expect(draft.json().text).toBe('');
    expect((await w.call('GET', `/api/drafts/conv-${ofAyse}`, web(AYSE))).json().text).toBe(
      'yarım cümle',
    );
    expect(
      (await w.call('PUT', `/api/drafts/conv-${ofAyse}`, web(ADMIN), { text: 'üstüne yaz' }))
        .statusCode,
    ).toBe(403);
    // Their own work they change as anybody does.
    const own = await w.start(web(ADMIN));
    const renamed = await w.call('PATCH', `/api/conversations/${own}`, web(ADMIN), {
      title: 'benim',
    });
    expect(renamed.statusCode, renamed.body).toBe(200);
  });

  it('what is nobody’s stays hidden from an administrator too', async () => {
    const w = await world(true, [ADMIN]);
    const old = await w.seed.unowned();
    const run = w.seed.run(old);
    w.seed.run(null);
    w.seed.agentRun(null, null);
    expect(await w.listed(web(ADMIN))).toEqual([]);
    expect((await w.call('GET', `/api/conversations/${old}`, web(ADMIN))).statusCode).toBe(404);
    expect((await w.call('GET', `/api/test-runs/${run}`, web(ADMIN))).statusCode).toBe(404);
    expect((await w.call('DELETE', `/api/conversations/${old}`, web(ADMIN))).statusCode).toBe(404);
    expect((await w.call('GET', '/api/test-runs/facets', web(ADMIN))).json().totalRuns).toBe(0);
    expect((await w.call('GET', '/api/agent-runs', web(ADMIN))).json().items).toEqual([]);
    expect(w.ownerOf(old)).toBeNull();
  });

  it('an administrator’s stream carries everybody’s events', async () => {
    const w = await world(true, [ADMIN]);
    const port = await listen(w.app);
    const open = (email: string): Promise<ServerMessage[]> =>
      new Promise((resolve, reject) => {
        const socket = new WebSocket(`ws://127.0.0.1:${port}${EVENTS_WS_PATH}`, {
          headers: { 'x-forwarded-email': email },
        });
        onCleanup(() => socket.terminate());
        const messages: ServerMessage[] = [];
        socket.on('message', (data) => messages.push(JSON.parse(String(data)) as ServerMessage));
        socket.once('error', reject);
        socket.once('open', () => resolve(messages));
      });
    const admin = await open(ADMIN);
    const bora = await open(BORA);
    await waitFor(() => admin.length > 0 && bora.length > 0);
    const ofAyse = await w.start(web(AYSE));
    const about = (messages: ServerMessage[], id: string): number =>
      messages.filter((m) => JSON.stringify(m).includes(id)).length;
    await waitFor(() => about(admin, ofAyse) > 2);
    expect(admin.some((m) => m.kind === 'delta')).toBe(true);
    expect(about(bora, ofAyse)).toBe(0);
  });
});

describe('K-373: locally nothing changes', () => {
  it('the machine’s own requests and a personal key see everything, as before', async () => {
    const w = await world(false);
    const LOCAL: Who = { headers: {} };
    const machine = await w.start(LOCAL);
    const viaKey = await w.start(mcp(AYSE));
    const asUser = await w.start(mcp(BORA, 'user'));
    expect(w.ownerOf(machine)).toBeNull();
    for (const who of [LOCAL, mcp(AYSE)]) {
      expect((await w.listed(who)).sort()).toEqual([machine, viaKey, asUser].sort());
      for (const id of [machine, viaKey, asUser])
        expect((await w.call('GET', `/api/conversations/${id}`, who)).statusCode).toBe(200);
      expect((await w.call('GET', '/api/test-runs', who)).statusCode).toBe(200);
      expect((await w.call('GET', '/api/agent-runs', who)).statusCode).toBe(200);
    }
    // Locally the first person to write in a conversation nobody owns still becomes its owner.
    const res = await w.call('POST', `/api/conversations/${machine}/messages`, mcp(AYSE), {
      text: 'devam',
      clientRequestId: rid(),
    });
    expect(res.statusCode, res.body).toBe(202);
    expect(w.ownerOf(machine)).toBe(await w.userId(mcp(AYSE)));
    // And an ordinary user is held to their own, as before (K-360).
    expect(
      (await w.call('GET', `/api/conversations/${viaKey}`, mcp(BORA, 'user'))).statusCode,
    ).toBe(404);
    expect(new Ownership(w.sqlite, { enforced: false }).enforced).toBe(false);
  });
});
