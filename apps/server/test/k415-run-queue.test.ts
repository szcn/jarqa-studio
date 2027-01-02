/**
 * K-415 (#647): a conversation's run waits for a free slot instead of being refused. The wait is
 * visible (`queueOf`, `GET /api/test-runs?conversationId=`), keeps arrival order, opens by
 * itself when a run ends and ends with a refusal when the turn is stopped.
 */
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { TestRunListResponse } from '@studio/contracts';
import { DEFAULT_EXECUTION_CONFIG } from '../src/config.ts';
import { ExecutionRefusal } from '../src/execution/engine-api.ts';
import { rig } from './execution-fakes.ts';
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

const two = { config: { execution: { ...DEFAULT_EXECUTION_CONFIG, maxTestRuns: 2 } } };

/** The promise's state without waiting for it. */
async function settled(promise: Promise<unknown>): Promise<boolean> {
  const mark = Symbol('pending');
  return (await Promise.race([promise.catch(() => undefined), Promise.resolve(mark)])) !== mark;
}

describe('K-415: a full house queues the next conversation', () => {
  it('waits while two runs are live, says where it stands and opens when one ends', async () => {
    const r = await rig(two);
    const a = r.caller({ conversationId: conversation(r.app) });
    const b = r.caller({ conversationId: conversation(r.app) });
    const third = conversation(r.app);
    const fourth = conversation(r.app);
    // K-466: whoever watches a conversation is told when its place changes, and when it is over.
    const told: [string, number | null][] = [];
    r.app.studio.bus.subscribe((event) => {
      if (event.type === 'run.queue')
        told.push([event.payload.conversationId, event.payload.queue?.ahead ?? null]);
    });
    const runA = await r.startRun(a);
    await r.startRun(b);
    expect(r.execution.runs.queueOf(third)).toBeNull();

    const waiting3 = r.startRun({ conversationId: third });
    await waitFor(() => r.execution.runs.queueOf(third) !== null);
    const waiting4 = r.startRun({ conversationId: fourth });
    await waitFor(() => r.execution.runs.queueOf(fourth) !== null);
    expect(r.execution.runs.queueOf(third)).toMatchObject({ ahead: 0, running: 2, limit: 2 });
    expect(r.execution.runs.queueOf(fourth)).toMatchObject({ ahead: 1, running: 2, limit: 2 });
    expect(await settled(waiting3)).toBe(false);
    // Nothing is recorded for a waiting start: the conversation has no run yet.
    expect(r.execution.runs.list({ conversationId: third, limit: 5 })).toEqual([]);

    const listed = await r.app.inject({ url: `/api/test-runs?conversationId=${third}` });
    expect(listed.statusCode).toBe(200);
    const body = TestRunListResponse.parse(listed.json());
    expect(body.items).toEqual([]);
    expect(body.queue).toMatchObject({ ahead: 0, running: 2, limit: 2 });
    expect(Number.isNaN(Date.parse(body.queue!.since))).toBe(false);
    // Asked without a conversation the list has no queue field at all.
    expect('queue' in (await r.app.inject({ url: '/api/test-runs' })).json()).toBe(false);

    await r.tools.finish(runA, { summary: 'a' }, a);
    const run3 = await waiting3;
    expect(r.tools.active(third)?.id).toBe(run3);
    expect(r.execution.runs.queueOf(third)).toBeNull();
    // The second in line moved up and still waits: both slots are taken again.
    expect(r.execution.runs.queueOf(fourth)).toMatchObject({ ahead: 0, running: 2, limit: 2 });
    expect(await settled(waiting4)).toBe(false);

    await r.tools.finish(run3, { summary: 'c' }, r.caller({ conversationId: third }));
    const run4 = await waiting4;
    expect(r.tools.active(fourth)?.id).toBe(run4);
    expect(r.execution.runs.queueOf(fourth)).toBeNull();
    const of = (id: string) => told.filter(([who]) => who === id).map(([, ahead]) => ahead);
    await waitFor(() => of(fourth).at(-1) === null);
    expect(of(third)).toEqual([0, null]);
    expect(of(fourth)).toEqual([1, 0, null]);
  });

  it('a newcomer does not overtake the queue when a slot frees', async () => {
    const r = await rig(two);
    const a = r.caller({ conversationId: conversation(r.app) });
    const runA = await r.startRun(a);
    await r.startRun({ conversationId: conversation(r.app) });
    const first = conversation(r.app);
    const late = conversation(r.app);
    const waitingFirst = r.startRun({ conversationId: first });
    await waitFor(() => r.execution.runs.queueOf(first) !== null);

    // The slot frees and, in the same tick, another conversation asks for a run.
    const finishing = r.tools.finish(runA, { summary: 'a' }, a);
    const waitingLate = r.startRun({ conversationId: late });
    await finishing;
    const runFirst = await waitingFirst;
    expect(r.tools.active(first)?.id).toBe(runFirst);
    await waitFor(() => r.execution.runs.queueOf(late) !== null);
    expect(r.execution.runs.queueOf(late)).toMatchObject({ ahead: 0, running: 2 });
    expect(await settled(waitingLate)).toBe(false);
  });

  it('a stopped turn leaves the queue with a refusal and the next one moves up', async () => {
    const r = await rig(two);
    const a = r.caller({ conversationId: conversation(r.app) });
    const runA = await r.startRun(a);
    await r.startRun({ conversationId: conversation(r.app) });
    const stopped = conversation(r.app);
    const next = conversation(r.app);
    const stop = new AbortController();
    const waitingStopped = r.startRun({ conversationId: stopped, signal: stop.signal });
    await waitFor(() => r.execution.runs.queueOf(stopped) !== null);
    const waitingNext = r.startRun({ conversationId: next });
    await waitFor(() => r.execution.runs.queueOf(next)?.ahead === 1);

    stop.abort();
    const err = await waitingStopped.catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ExecutionRefusal);
    expect((err as ExecutionRefusal).code).toBe('run_not_active');
    expect((err as ExecutionRefusal).message).toContain('sırada beklerken');
    expect(r.execution.runs.queueOf(stopped)).toBeNull();
    expect(r.execution.runs.queueOf(next)).toMatchObject({ ahead: 0 });
    expect(r.execution.runs.list({ conversationId: stopped, limit: 5 })).toEqual([]);

    await r.tools.finish(runA, { summary: 'a' }, a);
    expect(r.tools.active(next)?.id).toBe(await waitingNext);
  });

  it('a start outside any conversation is still refused, and never more runs than slots', async () => {
    const r = await rig(two);
    await r.startRun({ conversationId: conversation(r.app) });
    await r.startRun({ conversationId: conversation(r.app) });
    const err = await r.startRun().catch((e: unknown) => e);
    expect((err as ExecutionRefusal).code).toBe('too_many_runs');

    // Three conversations ask at once for the two slots of a fresh server: two open, one waits.
    const s = await rig(two);
    const ids = [conversation(s.app), conversation(s.app), conversation(s.app)];
    const starts = ids.map((conversationId) => s.startRun({ conversationId }));
    await waitFor(() => ids.filter((id) => s.tools.active(id) !== null).length === 2);
    expect(ids.filter((id) => s.execution.runs.queueOf(id) !== null)).toHaveLength(1);
    const waitingId = ids.find((id) => s.execution.runs.queueOf(id) !== null)!;
    expect(s.execution.runs.queueOf(waitingId)).toMatchObject({ ahead: 0, running: 2, limit: 2 });
    expect(await settled(starts[ids.indexOf(waitingId)]!)).toBe(false);
  });
});
