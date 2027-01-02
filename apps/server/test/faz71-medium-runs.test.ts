/**
 * FAZ 7.1 medium / low server findings around live runs (fake browser and HTTP engines):
 *  - F-03 / #159 (K-141): a run held in `paused` / `waiting_for_input` too long is cancelled.
 *  - C-06 (K-142): a live run sees its environment narrowed or removed at once and ends.
 *  - A-02 (K-143): shutdown fits its budget even when closing a run's browser hangs.
 *  - D-06 (K-144): edit / retry dismisses the superseded answer's question and cancels the run
 *    that waited for it.
 */
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { DEFAULT_EXECUTION_CONFIG } from '../src/config.ts';
import { openDatabase } from '../src/db/connection.ts';
import { SHUTDOWN_GRACE_MS, SHUTDOWN_HARD_EXIT_MS } from '../src/shutdown.ts';
import { createOriginPolicy, narrowablePolicy, StudioOrigins } from '../src/execution/policy.ts';
import { SUPERSEDED_RUN_REASON } from '../src/agents/runtime.ts';
import { createDone, idle, post, rid, sendDone } from './chat-helpers.ts';
import { CASE, rig } from './execution-fakes.ts';
import { ScriptedProvider } from './fake-provider.ts';
import type { Rig } from './execution-fakes.ts';

function conversation(app: FastifyInstance): string {
  const id = randomUUID();
  const now = new Date().toISOString();
  app.studio.database.sqlite
    .prepare(
      `INSERT INTO conversations (id, title, title_source, provider_kind, created_at, updated_at)
       VALUES (?, 'Konuşma', 'auto', 'claude-local', ?, ?)`,
    )
    .run(id, now, now);
  return id;
}

function question(
  app: FastifyInstance,
  conversationId: string,
  testRunId: string | null,
  messageId: string = randomUUID(),
): string {
  const id = randomUUID();
  app.studio.database.sqlite
    .prepare(
      `INSERT INTO agent_questions (id, conversation_id, message_id, agent_id, questions_json, status, test_run_id, created_at)
       VALUES (?, ?, ?, 'ui-test-expert', ?, 'open', ?, ?)`,
    )
    .run(
      id,
      conversationId,
      messageId,
      JSON.stringify([{ id: 'q1', kind: 'text', text: 'Hangi hesap?' }]),
      testRunId,
      new Date().toISOString(),
    );
  return id;
}

const until = async (check: () => boolean, ms = 3000): Promise<void> => {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
};

const heldRig = (runHoldLimitMs: number): Promise<Rig> =>
  rig({ config: { execution: { ...DEFAULT_EXECUTION_CONFIG, runHoldLimitMs } } });

describe('F-03 / #159 (K-141): an upper limit for held runs', () => {
  it('a run left paused is cancelled with a truthful reason and frees its slot', async () => {
    const r = await heldRig(150);
    const caller = r.caller({ conversationId: conversation(r.app) });
    const runId = await r.startRun(caller);
    await r.tools.beginCase(runId, CASE, caller);
    await r.tools.open(runId, '/login', caller);
    expect(r.browser.open).toBe(1);
    r.execution.runs.pause(runId);
    expect(r.execution.runs.get(runId).state).toBe('paused');
    await until(() => r.execution.runs.get(runId).state === 'cancelled');
    const run = r.execution.runs.get(runId);
    expect(run.stateReason).toMatch(/duraklatılmış kaldı; bekleme sınırı aşıldığı için iptal/);
    expect(r.execution.runs.detail(runId).cases[0]).toMatchObject({ result: 'cancelled' });
    expect(r.execution.runs.stats().liveRuns).toBe(0);
    expect(r.browser.open).toBe(0);
  });

  it('a run waiting for an answer is cancelled and its question closed', async () => {
    const r = await heldRig(150);
    const conversationId = conversation(r.app);
    const caller = r.caller({ conversationId });
    const runId = await r.startRun(caller);
    await r.tools.beginCase(runId, CASE, caller);
    const questionId = question(r.app, conversationId, runId);
    r.tools.waitForInput(runId, questionId);
    expect(r.execution.runs.get(runId).state).toBe('waiting_for_input');
    await until(() => r.execution.runs.get(runId).state === 'cancelled');
    expect(r.execution.runs.get(runId).stateReason).toMatch(
      /kullanıcı yanıtını bekledi; bekleme sınırı aşıldığı için iptal/,
    );
    await until(() => r.app.studio.agents.runtime.question(questionId).status === 'dismissed');
    // The slot is free.
    await expect(r.startRun(r.caller())).resolves.toEqual(expect.any(String));
  });

  it('resuming in time stops the hold limit; the run goes on', async () => {
    const r = await heldRig(300);
    const caller = r.caller();
    const runId = await r.startRun(caller);
    await r.tools.beginCase(runId, CASE, caller);
    r.execution.runs.pause(runId);
    await new Promise((resolve) => setTimeout(resolve, 100));
    r.execution.runs.resume(runId);
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(r.execution.runs.get(runId).state).toBe('running');
  });
});

describe('C-06 (K-142): environment changes reach a live run', () => {
  const environmentOf = (r: Rig) => r.execution.environments.list()[0]!;
  const save = (r: Rig, changes: Record<string, unknown>) => {
    const environment = environmentOf(r);
    return r.app.inject({
      method: 'PUT',
      url: `/api/environments/${environment.id}`,
      payload: {
        name: environment.name,
        baseUrl: environment.baseUrl,
        extraOrigins: environment.extraOrigins,
        kind: environment.kind,
        allowWrites: environment.allowWrites,
        ...changes,
      },
    });
  };

  it('taking writes away ends the run with the reason; a later write is refused', async () => {
    const r = await rig();
    const caller = r.caller();
    const runId = await r.startRun(caller);
    await r.tools.beginCase(runId, CASE, caller);
    await r.tools.open(runId, '/login', caller);
    const res = await save(r, { allowWrites: false });
    expect(res.statusCode, res.body).toBe(200);
    await until(() => r.execution.runs.get(runId).state === 'cancelled');
    expect(r.execution.runs.get(runId).stateReason).toBe(
      'Ortam "Mağaza" daraltıldı (veri değiştirme izni kaldırıldı); koşu durduruldu.',
    );
    expect(r.execution.runs.detail(runId).cases[0]).toMatchObject({ result: 'cancelled' });
    await expect(
      r.tools.request(
        runId,
        { description: 'Ekle', spec: { method: 'POST', url: '/api/items' }, assertions: [] },
        caller,
      ),
    ).rejects.toMatchObject({ code: 'run_not_active' });
    expect(r.http.requests).toHaveLength(0);
    expect(r.browser.open).toBe(0);
  });

  it('turning the environment into production ends the run too', async () => {
    const r = await rig();
    const runId = await r.startRun();
    await save(r, { kind: 'production' });
    await until(() => r.execution.runs.get(runId).state === 'cancelled');
    expect(r.execution.runs.get(runId).stateReason).toMatch(/veri değiştirme izni kaldırıldı/);
  });

  it('removing the environment ends the run', async () => {
    const r = await rig();
    const runId = await r.startRun();
    const res = await r.app.inject({
      method: 'DELETE',
      url: `/api/environments/${environmentOf(r).id}`,
    });
    expect(res.statusCode, res.body).toBe(204);
    await until(() => r.execution.runs.get(runId).state === 'cancelled');
    expect(r.execution.runs.get(runId).stateReason).toBe(
      'Ortam "Mağaza" silindi; koşu durduruldu.',
    );
    expect(r.execution.runs.stats().liveRuns).toBe(0);
  });

  it('a rename or a widening leaves the run alone', async () => {
    const r = await rig();
    const runId = await r.startRun();
    await save(r, { name: 'Mağaza 2', extraOrigins: ['http://127.0.0.1:8893'] });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(r.execution.runs.get(runId).state).toBe('planning');
    expect(r.execution.runs.stats().liveRuns).toBe(1);
  });

  it('narrowablePolicy only ever narrows; the same object is read on every request', () => {
    const studio = new StudioOrigins({ ports: [], origins: [] });
    const policy = narrowablePolicy(
      createOriginPolicy(
        {
          baseUrl: 'http://127.0.0.1:8890',
          extraOrigins: ['http://127.0.0.1:8891'],
          kind: 'test',
          allowWrites: true,
        },
        studio,
      ),
    );
    expect(policy.allowWrites).toBe(true);
    expect(policy.allows('http://127.0.0.1:8891/x')).toBe(true);
    // A wider policy does not widen.
    policy.narrow(
      createOriginPolicy(
        {
          baseUrl: 'http://127.0.0.1:8890',
          extraOrigins: ['http://127.0.0.1:8892'],
          kind: 'test',
          allowWrites: true,
        },
        studio,
      ),
    );
    expect(policy.allows('http://127.0.0.1:8891/x')).toBe(false);
    expect(policy.allows('http://127.0.0.1:8892/x')).toBe(false);
    expect(policy.allows('http://127.0.0.1:8890/x')).toBe(true);
    policy.narrow(
      createOriginPolicy(
        { baseUrl: 'http://127.0.0.1:8890', extraOrigins: [], kind: 'test', allowWrites: false },
        studio,
      ),
    );
    expect(policy.allowWrites).toBe(false);
    policy.revoke();
    expect(policy.allows('http://127.0.0.1:8890/x')).toBe(false);
    expect(policy.allowsStatic('http://127.0.0.1:8890/x.png')).toBe(false);
  });
});

describe('A-02 (K-143): one shutdown budget', () => {
  /** The run was told of, and written down as, ended by the shutdown. */
  async function closedByShutdown(r: Rig, runId: string): Promise<void> {
    const states = r.events
      .filter((event) => event.type === 'run.state')
      .map((event) => (event.payload as { state: string }).state);
    expect(states.at(-1)).toBe('error');
    const db = openDatabase(r.dataDir);
    try {
      expect(
        db.sqlite.prepare('SELECT state, state_reason FROM test_runs WHERE id = ?').get(runId),
      ).toEqual({ state: 'error', state_reason: 'Sunucu kapandı; koşu tamamlanamadı.' });
    } finally {
      await db.close();
    }
  }

  it('the hard exit comes after the whole graceful budget', () => {
    expect(SHUTDOWN_HARD_EXIT_MS).toBeGreaterThan(SHUTDOWN_GRACE_MS);
  });

  it('a run whose browser never closes is still closed with the shutdown reason, in budget', async () => {
    const r = await rig({ shutdownGraceMs: 1000 });
    const caller = r.caller();
    const runId = await r.startRun(caller);
    await r.tools.beginCase(runId, CASE, caller);
    await r.tools.open(runId, '/login', caller);
    // Closing the session hangs (a stuck trace stop) until the browser process is killed.
    let kill: () => void = () => {};
    const killed = new Promise<void>((resolve) => (kill = resolve));
    const session = r.browser.sessions[0]!;
    session.close = async () => {
      await killed;
      session.closed = true;
      return { trace: null };
    };
    const shutdown = r.browser.shutdown.bind(r.browser);
    r.browser.shutdown = () => {
      kill();
      return shutdown();
    };
    const started = Date.now();
    await r.app.close();
    expect(Date.now() - started).toBeLessThan(1000 + 1500);
    expect(r.browser.shutdowns).toBe(1);
    await closedByShutdown(r, runId);
  });

  it('a fix request or Slack waiting for the network does not hold it: the run is closed too', async () => {
    const r = await rig({ shutdownGraceMs: 1000 });
    const caller = r.caller();
    const runId = await r.startRun(caller);
    await r.tools.beginCase(runId, CASE, caller);
    const { fixes } = r.app.studio;
    fixes.advance = () => new Promise<void>(() => undefined);
    fixes.start();
    const started = Date.now();
    await r.app.close();
    // A part of the one budget, not a wait of its own before it.
    expect(Date.now() - started).toBeLessThan(1500);
    await closedByShutdown(r, runId);
  }, 10_000);
});

describe('D-06 (K-144): edit and retry close what the superseded answers left open', () => {
  const statusOf = (r: Rig, id: string): string =>
    (
      r.app.studio.database.sqlite
        .prepare('SELECT status FROM agent_questions WHERE id = ?')
        .get(id) as { status: string }
    ).status;

  /** Two turns; the second answer asked a question its run waits for. */
  async function setup() {
    const r = await rig({ providers: [new ScriptedProvider()] });
    const first = await createDone(r.app, 'Merhaba');
    const conversationId = first.conversation.id;
    const second = await sendDone(r.app, conversationId, 'Girişi test et');
    const caller = r.caller({ conversationId });
    const runId = await r.startRun(caller);
    await r.tools.beginCase(runId, CASE, caller);
    const asked = question(r.app, conversationId, runId, second.assistantMessage.id);
    // An earlier answer's open question (not superseded below) stays open.
    const earlier = question(r.app, conversationId, null, first.assistantMessage.id);
    r.tools.waitForInput(runId, asked);
    expect(r.execution.runs.get(runId).state).toBe('waiting_for_input');
    return { r, conversationId, first, second, runId, asked, earlier };
  }

  it('editing the message dismisses the question and cancels the waiting run with the reason', async () => {
    const { r, conversationId, second, runId, asked, earlier } = await setup();
    const res = await post(
      r.app,
      `/api/conversations/${conversationId}/messages/${second.userMessage.id}/edit`,
      { text: 'Kaydı test et', clientRequestId: rid() },
    );
    expect(res.statusCode, res.body).toBe(202);
    await idle(r.app, conversationId);
    expect(statusOf(r, asked)).toBe('dismissed');
    expect(statusOf(r, earlier)).toBe('open');
    await until(() => r.execution.runs.get(runId).state === 'cancelled');
    expect(r.execution.runs.get(runId).stateReason).toBe(SUPERSEDED_RUN_REASON);
    expect(r.execution.runs.detail(runId).cases[0]).toMatchObject({ result: 'cancelled' });
    expect(r.execution.runs.stats().liveRuns).toBe(0);
    const closed = r.events.filter(
      (event) =>
        event.type === 'question.answered' &&
        (event.payload as { questionId: string }).questionId === asked,
    );
    expect(closed).toHaveLength(1);
  });

  it('retrying the answer does the same', async () => {
    const { r, conversationId, second, runId, asked } = await setup();
    const res = await post(
      r.app,
      `/api/conversations/${conversationId}/messages/${second.assistantMessage.id}/retry`,
      { clientRequestId: rid() },
    );
    expect(res.statusCode, res.body).toBe(202);
    await idle(r.app, conversationId);
    expect(statusOf(r, asked)).toBe('dismissed');
    await until(() => r.execution.runs.get(runId).state === 'cancelled');
    expect(r.execution.runs.get(runId).stateReason).toBe(SUPERSEDED_RUN_REASON);
  });

  it('a plain new message leaves the question and its run alone', async () => {
    const { r, conversationId, runId, asked } = await setup();
    await sendDone(r.app, conversationId, 'Bir şey daha');
    expect(statusOf(r, asked)).toBe('open');
    expect(r.execution.runs.get(runId).state).toBe('waiting_for_input');
  });
});
