/**
 * A test run that is over leaves no question waiting: whatever ended it, every question it
 * asked that is still open is dismissed once, and a later answer is a 409.
 */
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { MemoryJiraSecrets } from '../../../tests/fixtures/jira-mock/secrets.ts';
import { expectApiError, idle, ofType, post } from './chat-helpers.ts';
import { CASE, rig } from './execution-fakes.ts';
import type { Rig } from './execution-fakes.ts';
import { agentScript, ScriptedProvider } from './fake-provider.ts';
import { waitFor } from './helpers.ts';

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

const ITEMS = [{ id: 'q1', kind: 'text', text: 'Hangi hesap?' }];
const SECRET_ITEMS = [{ id: 'q1', kind: 'secret', text: 'Parola', secretName: 'PAROLA' }];

function question(
  app: FastifyInstance,
  conversationId: string,
  testRunId: string | null,
  items: object[] = ITEMS,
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
      randomUUID(),
      JSON.stringify(items),
      testRunId,
      new Date().toISOString(),
    );
  return id;
}

const statusOf = (r: Rig, id: string): string =>
  (
    r.app.studio.database.sqlite
      .prepare('SELECT status FROM agent_questions WHERE id = ?')
      .get(id) as { status: string }
  ).status;

const closings = (r: Rig, id: string) =>
  ofType(r.events, 'question.answered')
    .filter((event) => event.payload.questionId === id)
    .map((event) => ({ status: event.payload.status, testRunId: event.payload.testRunId }));

/** A run that waits for `asked`; `free` belongs to no run, `other` to another (live) run. */
async function waiting(options: Parameters<typeof rig>[0] = {}) {
  const r = await rig(options);
  const conversationId = conversation(r.app);
  const caller = r.caller({ conversationId });
  const runId = await r.startRun(caller);
  await r.tools.beginCase(runId, CASE, caller);
  const asked = question(r.app, conversationId, runId);
  const free = question(r.app, conversationId, null);
  r.tools.waitForInput(runId, asked);
  expect(r.execution.runs.get(runId).state).toBe('waiting_for_input');
  return { r, conversationId, caller, runId, asked, free };
}

async function expectDismissedOnce(
  built: Awaited<ReturnType<typeof waiting>>,
  runState: string,
): Promise<void> {
  const { r, runId, asked, free } = built;
  expect(r.execution.runs.get(runId).state).toBe(runState);
  expect(statusOf(r, asked)).toBe('dismissed');
  expect(closings(r, asked)).toEqual([{ status: 'dismissed', testRunId: runId }]);
  // The question of no run is not touched.
  expect(statusOf(r, free)).toBe('open');
  expect(closings(r, free)).toEqual([]);
  // A later answer (or a second dismissal) changes nothing.
  expectApiError(
    await post(r.app, `/api/questions/${asked}/answer`, { answers: [{ id: 'q1', value: 'x' }] }),
    409,
    'conflict',
  );
  await post(r.app, `/api/questions/${asked}/dismiss`);
  expect(closings(r, asked)).toHaveLength(1);
}

describe('a run that ended dismisses the questions it left open', () => {
  it('run.finish by another agent of the tree, while the run waits for the answer', async () => {
    const built = await waiting();
    const { r, runId, caller } = built;
    // Allowed: finishing is not blocked by a pending question; the question is dismissed.
    const expert = r.caller({
      conversationId: caller.conversationId,
      agentRunId: caller.agentRunId,
      agentId: 'api-test-expert',
    });
    const { run } = await r.tools.finish(runId, { summary: 'bitti' }, expert);
    expect(run.state).toBe('completed');
    expect(r.execution.runs.detail(runId).questionId).toBeNull();
    await expectDismissedOnce(built, 'completed');
  });

  it('a question the run no longer waits for (the agent went on) is dismissed too', async () => {
    const built = await waiting();
    const { r, runId, caller } = built;
    await r.tools.open(runId, '/login', caller); // a tool call: the run is running again
    expect(r.execution.runs.get(runId).state).toBe('running');
    expect(statusOf(r, built.asked)).toBe('open');
    await r.tools.finish(runId, { summary: '' }, caller);
    await expectDismissedOnce(built, 'completed');
  });

  it('stop by the user', async () => {
    const built = await waiting();
    await built.r.execution.runs.stop(built.runId);
    await expectDismissedOnce(built, 'cancelled');
  });

  it('a ceiling that ends the run', async () => {
    const built = await waiting({ execution: { limits: { maxSteps: 1 } } });
    const { r, runId, caller } = built;
    await r.tools.open(runId, '/login', caller);
    await expect(r.tools.open(runId, '/login', caller)).rejects.toThrow();
    await expectDismissedOnce(built, 'failed');
  });

  it('the agent run that drove it ended with an error', async () => {
    const built = await waiting();
    await built.r.tools.agentRunEnded(built.caller.agentRunId!, 'failed', 'sağlayıcı hatası');
    await expectDismissedOnce(built, 'failed');
  });

  it('driverless close: dismissing the awaited question ends the run, with one event', async () => {
    const r = await rig();
    const conversationId = conversation(r.app);
    const caller = r.caller({ conversationId, agentRunId: null });
    const runId = await r.startRun(caller);
    const asked = question(r.app, conversationId, runId);
    const second = question(r.app, conversationId, runId);
    r.tools.waitForInput(runId, asked);
    expect((await post(r.app, `/api/questions/${asked}/dismiss`)).statusCode).toBe(200);
    await waitFor(() => r.execution.runs.get(runId).state === 'completed');
    expect(r.execution.runs.get(runId).state).toBe('completed');
    expect(closings(r, asked)).toEqual([{ status: 'dismissed', testRunId: runId }]);
    // The run's other open question went with it.
    expect(closings(r, second)).toEqual([{ status: 'dismissed', testRunId: runId }]);
  });

  it('shutdown', async () => {
    const built = await waiting();
    await built.r.execution.shutdown();
    expect(statusOf(built.r, built.asked)).toBe('dismissed');
    expect(closings(built.r, built.asked)).toEqual([
      { status: 'dismissed', testRunId: built.runId },
    ]);
    expect(statusOf(built.r, built.free)).toBe('open');
  });

  it('startup recovery: a run a dead process left live, and questions of runs long over', async () => {
    const r = await rig();
    const sqlite = r.app.studio.database.sqlite;
    const conversationId = conversation(r.app);
    const caller = r.caller({ conversationId });
    // A finished run made to look like one a dead process left `waiting_for_input`.
    const dead = await r.startRun(caller);
    await r.tools.finish(dead, { summary: '' }, caller);
    sqlite.prepare(`UPDATE test_runs SET state = 'waiting_for_input' WHERE id = ?`).run(dead);
    const ofDead = question(r.app, conversationId, dead);
    // A run that ended before this fix existed: its question was left open.
    const old = await r.startRun(caller);
    await r.tools.finish(old, { summary: '' }, caller);
    const ofOld = question(r.app, conversationId, old);
    const ofGone = question(r.app, conversationId, randomUUID());
    // A live run and a question of no run: both stay.
    const live = await r.startRun(caller);
    const ofLive = question(r.app, conversationId, live);
    const free = question(r.app, conversationId, null);

    expect(r.execution.recover().runs).toBe(1);
    expect(r.execution.runs.get(dead).state).toBe('error');
    expect(closings(r, ofDead)).toEqual([{ status: 'dismissed', testRunId: dead }]);
    expect(statusOf(r, ofOld)).toBe('open');

    expect(r.app.studio.agents.runtime.dismissEndedRunQuestions()).toBe(2);
    expect(closings(r, ofOld)).toEqual([{ status: 'dismissed', testRunId: old }]);
    expect(statusOf(r, ofGone)).toBe('dismissed');
    expect(statusOf(r, ofLive)).toBe('open');
    expect(statusOf(r, free)).toBe('open');
    expect(r.app.studio.agents.runtime.dismissEndedRunQuestions()).toBe(0);
    expect(closings(r, ofDead)).toHaveLength(1);
    expect(r.execution.runs.get(live).state).not.toBe('error');
  });

  it('a secret answered after the run ended is refused: nothing is kept for the next run', async () => {
    const r = await rig();
    const conversationId = conversation(r.app);
    const caller = r.caller({ conversationId });
    const runId = await r.startRun(caller);
    const asked = question(r.app, conversationId, runId, SECRET_ITEMS);
    r.tools.waitForInput(runId, asked);
    await r.tools.finish(runId, { summary: '' }, caller);
    expectApiError(
      await post(r.app, `/api/questions/${asked}/answer`, {
        answers: [{ id: 'q1', value: 'cok-gizli-parola-1' }],
      }),
      409,
      'conflict',
    );
    const next = await r.startRun(r.caller({ conversationId }));
    await r.tools.beginCase(next, CASE, caller);
    await expect(
      r.tools.request(
        next,
        {
          description: 'giriş',
          spec: { method: 'GET', url: '/x', headers: { authorization: '{{secret:PAROLA}}' } },
          assertions: [{ type: 'status', expected: 200 }],
        },
        caller,
      ),
    ).rejects.toMatchObject({ code: 'secret_unknown' });
  });

  it('a secret the user does not have: the waiting run goes on, no vault and no later run gets anything', async () => {
    const store = new MemoryJiraSecrets();
    const provider = new ScriptedProvider();
    provider.script = agentScript(provider, [{ text: 'sürdürdüm' }]);
    const r = await rig({ environmentSecrets: store, providers: [provider] });
    const env = r.execution.environments.list()[0]!;
    const conversationId = conversation(r.app);
    const caller = r.caller({ conversationId });
    const login = (runId: string) =>
      r.tools.request(
        runId,
        {
          description: 'giriş',
          spec: { method: 'GET', url: '/x', headers: { authorization: '{{secret:PAROLA}}' } },
          assertions: [{ type: 'status', expected: 200 }],
        },
        caller,
      );
    const vault = {
      environmentId: env.id,
      environmentName: env.name,
      entry: 'parola',
      overwrites: false,
    };
    const runId = await r.startRun(caller);
    await r.tools.beginCase(runId, CASE, caller);
    const asked = question(r.app, conversationId, runId, [{ ...SECRET_ITEMS[0], vault }]);
    r.tools.waitForInput(runId, asked);
    const res = await post(r.app, `/api/questions/${asked}/answer`, {
      answers: [{ id: 'q1', declined: true }],
    });
    expect(res.statusCode, res.body).toBe(200);
    expect(closings(r, asked)).toEqual([{ status: 'answered', testRunId: runId }]);
    expect(r.execution.runs.get(runId).state).toBe('running');
    await expect(login(runId)).rejects.toMatchObject({ code: 'secret_unknown' });
    expect(await r.execution.secrets!.names(env.id)).toEqual([]);

    // Asked with no run alive, the answer would be parked for the next run: there is nothing to park.
    await r.tools.finish(runId, { summary: '' }, caller);
    await idle(r.app, conversationId);
    const free = question(r.app, conversationId, null, SECRET_ITEMS);
    const parked = await post(r.app, `/api/questions/${free}/answer`, {
      answers: [{ id: 'q1', declined: true }],
    });
    expect(parked.statusCode, parked.body).toBe(200);
    await idle(r.app, conversationId);
    const next = await r.startRun(caller);
    await r.tools.beginCase(next, CASE, caller);
    await expect(login(next)).rejects.toMatchObject({ code: 'secret_unknown' });
  });
});
