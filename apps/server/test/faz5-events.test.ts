import { randomUUID } from 'node:crypto';
import { cpSync, readdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { EventPageResponse } from '@studio/contracts';
import type { ExecutionEvent } from '@studio/contracts';
import { openDatabase } from '../src/db/connection.ts';
import { EventStore } from '../src/db/events-store.ts';
import { deriveEventIds } from '../src/events/scope.ts';
import { MIGRATIONS_DIR } from '../src/paths.ts';
import { byAgent } from './agent-helpers.ts';
import { chat, connect, createDone, expectApiError, ofType, sendDone } from './chat-helpers.ts';
import { CASE, rig, VISIBLE } from './execution-fakes.ts';
import type { Rig } from './execution-fakes.ts';
import { agentRig, ask, BEGIN, get, lastQuestion, readEventLog, START } from './faz5-helpers.ts';
import { listen, onCleanup, tempDir, waitFor } from './helpers.ts';

/** A run with a case, a page, an assertion, an HTTP exchange and some frames. */
async function busyRun(r: Rig, conversationId: string | null = null): Promise<string> {
  const caller = r.caller({ conversationId });
  const runId = await r.startRun(caller);
  await r.tools.beginCase(runId, CASE, caller);
  await r.tools.open(runId, '/', caller);
  r.browser.sessions[r.browser.sessions.length - 1]!.emitFrame();
  await r.tools.assertUi(runId, { description: 'ok', spec: VISIBLE }, caller);
  r.browser.sessions[r.browser.sessions.length - 1]!.emitFrame();
  await r.tools.request(
    runId,
    {
      description: 'Liste',
      spec: { method: 'GET', url: '/api/items' },
      assertions: [{ type: 'status', expected: 200 }],
    },
    caller,
  );
  await r.tools.finish(runId, { summary: 'bitti' }, caller);
  return runId;
}

describe('envelope ids (FAZ 5)', () => {
  it('derives the precise ids from the payload; an explicit value wins', () => {
    expect(
      deriveEventIds({
        type: 'run.step.updated',
        sessionId: 'c1',
        runId: 'r1',
        stepId: 's1',
        payload: { runId: 'r1', stepId: 's1', caseId: 'k1', index: 0, status: 'running' },
      }),
    ).toEqual({
      sessionId: 'c1',
      runId: 'r1',
      agentId: null,
      stepId: 's1',
      testRunId: 'r1',
      agentRunId: null,
      caseId: 'k1',
      messageId: null,
    });
    // tool.* and agent.run.*: the legacy `runId` is the AGENT run.
    expect(
      deriveEventIds({
        type: 'tool.started',
        sessionId: 'c1',
        runId: 'ar1',
        agentId: 'ui-test-expert',
        payload: {
          conversationId: 'c1',
          messageId: 'm1',
          runId: 'ar1',
          toolUseId: 't1',
          tool: 'browser.act',
          summary: 'x',
        },
      }),
    ).toMatchObject({
      testRunId: null,
      agentRunId: 'ar1',
      messageId: 'm1',
      agentId: 'ui-test-expert',
    });
    expect(
      deriveEventIds({
        type: 'question.asked',
        sessionId: 'c1',
        runId: 'ar1',
        agentId: 'ui-test-expert',
        payload: { questionId: 'q', conversationId: 'c1', messageId: 'm1', testRunId: 'r1' },
      }),
    ).toMatchObject({ testRunId: 'r1', agentRunId: 'ar1', messageId: 'm1' });
    // The conversation falls back to the payload; `agent.changed` names no actor.
    expect(
      deriveEventIds({ type: 'conversation.updated', payload: { conversationId: 'c9' } }),
    ).toMatchObject({ sessionId: 'c9' });
    expect(
      deriveEventIds({ type: 'agent.changed', payload: { agentId: 'x', revision: 1 } }),
    ).toMatchObject({ agentId: null });
    expect(
      deriveEventIds({
        type: 'run.created',
        testRunId: 'explicit',
        payload: { runId: 'r1', conversationId: null },
      }),
    ).toMatchObject({ testRunId: 'explicit' });
  });

  it('every run event carries the run, and the step / case / agent it belongs to', async () => {
    const r = await rig();
    const agentRunId = randomUUID();
    const caller = r.caller({ agentRunId });
    const runId = await r.startRun(caller);
    await r.tools.beginCase(runId, CASE, caller);
    await r.tools.open(runId, '/', caller);
    await r.tools.assertUi(runId, { description: 'ok', spec: VISIBLE }, caller);
    r.browser.sessions[0]!.emitFrame();
    await r.tools.finish(runId, { summary: 'bitti' }, caller);

    const ofRun = r.events.filter((e) => e.type.startsWith('run.'));
    expect(ofRun.length).toBeGreaterThan(8);
    for (const event of ofRun) expect(event.testRunId, event.type).toBe(runId);

    expect(ofType(r.events, 'run.created')[0]).toMatchObject({
      agentRunId,
      payload: { runId, agentRunId },
    });
    for (const event of ofType(r.events, 'run.state'))
      expect(event).toMatchObject({ agentRunId, payload: { agentRunId } });

    const steps = ofType(r.events, 'run.step.updated');
    for (const event of steps)
      expect(event).toMatchObject({
        stepId: event.payload.stepId,
        agentId: 'ui-test-expert',
        payload: { agentId: 'ui-test-expert' },
      });
    // A step event says what kind of step it is, as the stored step does: no REST read needed
    // to choose between the browser and the API surface.
    const stored = new Map(
      r.execution.runs.steps(runId, { after: -1, limit: 500 }).items.map((s) => [s.id, s]),
    );
    for (const event of steps)
      expect(event.payload).toMatchObject({
        kind: stored.get(event.payload.stepId)!.kind,
        tool: stored.get(event.payload.stepId)!.tool,
      });
    expect(new Set(steps.map((e) => e.payload.tool))).toEqual(
      new Set([...stored.values()].map((s) => s.tool)),
    );
    expect(steps.map((e) => e.payload.kind)).toContain('browser');
    expect(steps.map((e) => e.payload.kind)).toContain('assertion');
    const cases = ofType(r.events, 'run.case.updated');
    expect(cases.length).toBeGreaterThan(0);
    for (const event of cases)
      expect(event).toMatchObject({ caseId: event.payload.caseId, agentId: 'ui-test-expert' });

    const assertion = ofType(r.events, 'run.assertion.recorded')[0]!;
    expect(assertion.payload.stepId).toEqual(expect.any(String));
    expect(assertion).toMatchObject({
      stepId: assertion.payload.stepId,
      caseId: assertion.payload.caseId,
    });
    expect(steps.map((e) => e.payload.stepId)).toContain(assertion.payload.stepId);

    const evidence = ofType(r.events, 'run.evidence.added');
    expect(evidence.length).toBeGreaterThan(0);
    for (const event of evidence) {
      const stored = r.execution.evidence.get(event.payload.evidenceId);
      expect(event.payload).toMatchObject({
        caseId: stored.caseId,
        stepId: stored.stepId,
        agentId: stored.agentId,
      });
      expect(event).toMatchObject({ caseId: stored.caseId, stepId: stored.stepId });
    }
    expect(ofType(r.events, 'run.frame')[0]).toMatchObject({ testRunId: runId });
  });

  it('message, question and draft events name their agent, agent run and message', async () => {
    const built = await agentRig();
    const { app, provider, events } = built;
    provider.script = byAgent(provider, {
      'ui-test-expert': (input) =>
        input.prompt.includes('başla')
          ? [START, ask([{ text: 'Hangi hesap?' }]), { text: 'Bekliyorum.' }]
          : [{ text: 'tamam' }],
    });
    const first = await createDone(app, 'başla', { agentId: 'ui-test-expert' });
    const conversationId = first.conversation.id;
    const question = await lastQuestion(app, conversationId);
    const run = [...built.fake.runs.values()][0]!;
    const agentRun = ofType(events, 'agent.run.started')[0]!;

    const started = ofType(events, 'message.started')[0]!;
    expect(started).toMatchObject({
      sessionId: conversationId,
      messageId: first.assistantMessage.id,
      agentId: 'ui-test-expert',
      agentRunId: agentRun.payload.runId,
      payload: { agentId: 'ui-test-expert', agentRunId: agentRun.payload.runId },
    });
    expect(ofType(events, 'message.completed')[0]).toMatchObject({
      agentRunId: agentRun.payload.runId,
      payload: { agentId: 'ui-test-expert', agentRunId: agentRun.payload.runId },
    });
    expect(agentRun).toMatchObject({ agentRunId: agentRun.payload.runId, testRunId: null });
    for (const event of events.filter((e) => e.type.startsWith('tool.')))
      expect(event).toMatchObject({
        sessionId: conversationId,
        agentRunId: agentRun.payload.runId,
        agentId: 'ui-test-expert',
        messageId: first.assistantMessage.id,
      });

    // Tool calls and agent runs name the live test run they work in (null outside a run).
    const tools = events.filter((e) => e.type.startsWith('tool.'));
    const tool = (type: string, name: string) =>
      tools.find((e) => e.type === type && (e.payload as { tool: string }).tool === name);
    // `run.start` begins outside a run and completes inside the one it opened.
    expect(tool('tool.started', 'run.start')).toMatchObject({
      testRunId: null,
      payload: { testRunId: null },
    });
    expect(tool('tool.completed', 'run.start')).toMatchObject({
      testRunId: run.id,
      payload: { testRunId: run.id },
    });
    expect(tool('tool.started', 'user.ask')).toMatchObject({
      testRunId: run.id,
      payload: { testRunId: run.id },
    });
    expect(tool('tool.completed', 'user.ask')).toMatchObject({ testRunId: run.id });
    expect(agentRun.payload.testRunId).toBeNull();
    expect(ofType(events, 'agent.run.completed')[0]).toMatchObject({
      testRunId: run.id,
      payload: { testRunId: run.id },
    });

    expect(ofType(events, 'question.asked')[0]).toMatchObject({
      sessionId: conversationId,
      testRunId: run.id,
      agentRunId: agentRun.payload.runId,
      agentId: 'ui-test-expert',
      messageId: first.assistantMessage.id,
    });

    const answer = await sendDone(app, conversationId, 'ayse', { questionId: question.id });
    expect(ofType(events, 'question.answered')[0]).toMatchObject({
      sessionId: conversationId,
      testRunId: run.id,
      messageId: first.assistantMessage.id,
      payload: { messageId: first.assistantMessage.id, answerMessageId: answer.userMessage.id },
    });
    // The turn that continues a waiting run starts inside it.
    expect(ofType(events, 'agent.run.started')[1]).toMatchObject({
      testRunId: run.id,
      payload: { testRunId: run.id },
    });
  });

  it('outside a run, tool and agent run events carry no test run', async () => {
    const { app, provider, events } = await agentRig();
    provider.script = byAgent(provider, {
      'qa-orchestrator': () => [
        { tool: 'skill.read', args: { name: 'form-validation' } },
        { text: 'okudum' },
      ],
    });
    await createDone(app, 'oku', { agentId: 'qa-orchestrator' });
    const seen = events.filter(
      (e) => e.type.startsWith('tool.') || e.type.startsWith('agent.run.'),
    );
    expect(seen.length).toBeGreaterThanOrEqual(4);
    for (const event of seen) {
      expect(event.testRunId, event.type).toBeNull();
      expect((event.payload as { testRunId?: unknown }).testRunId, event.type).toBeNull();
    }
  });

  it('events written before FAZ 5 still parse: the new ids are null', async () => {
    const { app } = await chat();
    const old = {
      v: 1,
      id: randomUUID(),
      timestamp: new Date().toISOString(),
      sequence: 1,
      sessionId: 'c1',
      runId: 'r1',
      agentId: null,
      stepId: null,
      type: 'run.state',
      payload: {
        runId: 'r1',
        conversationId: 'c1',
        state: 'running',
        pausePending: false,
        result: null,
      },
    };
    app.studio.database.sqlite.prepare('DELETE FROM events').run();
    app.studio.database.sqlite
      .prepare(
        `INSERT INTO events (sequence, id, type, session_id, timestamp, event_json, test_run_id)
         VALUES (1, ?, 'run.state', 'c1', ?, ?, 'r1')`,
      )
      .run(old.id, old.timestamp, JSON.stringify(old));
    const page = app.studio.stores.events.page('run', 'r1', 0, 10);
    expect(page.resyncRequired).toBe(false);
    expect(page.items[0]).toMatchObject({
      testRunId: null,
      agentRunId: null,
      caseId: null,
      messageId: null,
    });
    expect(page.items[0]!.payload).not.toHaveProperty('agentRunId');
  });
});

describe('GET /api/event-log', () => {
  it('replaying a conversation from 0 yields exactly what the stream delivered, in order', async () => {
    const { app } = await chat();
    const port = await listen(app);
    const client = await connect(port);
    await waitFor(() => client.messages.length >= 1);

    const one = await createDone(app, 'ilk konuşma');
    const two = await createDone(app, 'öteki konuşma');
    await sendDone(app, one.conversation.id, 'devam');
    await sendDone(app, two.conversation.id, 'öteki devam');
    await sendDone(app, one.conversation.id, 'bir daha');
    const last = app.studio.bus.lastSequence;
    await waitFor(() => client.events().some((e) => e.sequence === last));

    for (const id of [one.conversation.id, two.conversation.id]) {
      const streamed = client.events().filter((e) => e.sessionId === id);
      expect(streamed.length).toBeGreaterThan(5);
      // Whatever the page size, the same events in the same order, none twice.
      for (const limit of [1, 2, 3, 500]) {
        const { items, pages } = await readEventLog(app, 'conversation', id, { limit });
        expect(items, `limit ${limit}`).toEqual(streamed);
        expect(new Set(items.map((e) => e.id)).size).toBe(items.length);
        for (const page of pages) {
          expect(page.items.length).toBeLessThanOrEqual(limit);
          expect(page.resyncRequired).toBe(false);
        }
        // The last page hands over to the stream: its cursor is the log's last sequence.
        expect(pages.at(-1)).toMatchObject({ hasMore: false, lastSequence: last });
      }
      // Resuming from the middle returns the rest.
      const middle = streamed[2]!.sequence;
      const rest = await readEventLog(app, 'conversation', id, { after: middle, limit: 2 });
      expect(rest.items).toEqual(streamed.slice(3));
    }
    // The other conversation's events never leak into a scope.
    const mine = await readEventLog(app, 'conversation', one.conversation.id);
    expect(mine.items.every((e) => e.sessionId === one.conversation.id)).toBe(true);
  });

  it('pages a test run and an agent run; ephemeral frames are not in the log', async () => {
    const r = await rig();
    const live: ExecutionEvent[] = [];
    const frames: ExecutionEvent[] = [];
    r.app.studio.bus.subscribe((event, delivery) =>
      (delivery.ephemeral ? frames : live).push(event),
    );
    const first = await busyRun(r);
    const second = await busyRun(r);
    expect(frames.length).toBeGreaterThanOrEqual(4);

    for (const runId of [first, second]) {
      const delivered = live.filter((e) => e.testRunId === runId);
      expect(delivered.length).toBeGreaterThan(10);
      const { items } = await readEventLog(r.app, 'run', runId, { limit: 4 });
      expect(items).toEqual(delivered);
      expect(items.some((e) => e.type === 'run.frame')).toBe(false);
      expect(items.map((e) => e.sequence)).toEqual(
        [...items.map((e) => e.sequence)].sort((a, b) => a - b),
      );
    }

    const built = await agentRig();
    built.provider.script = byAgent(built.provider, {
      'ui-test-expert': [START, BEGIN, { text: 'bitti' }],
    });
    const done = await createDone(built.app, 'başla', { agentId: 'ui-test-expert' });
    const agentRunId = ofType(built.events, 'agent.run.started')[0]!.payload.runId;
    const ofAgentRun = await readEventLog(built.app, 'agentRun', agentRunId, { limit: 3 });
    expect(ofAgentRun.items).toEqual(built.events.filter((e) => e.agentRunId === agentRunId));
    expect(ofAgentRun.items.map((e) => e.type)).toEqual(
      expect.arrayContaining([
        'agent.run.started',
        'message.started',
        'tool.started',
        'tool.completed',
        'message.completed',
        'agent.run.completed',
      ]),
    );
    expect(done.conversation.id).toBe(ofAgentRun.items[0]!.sessionId);
  });

  it('page boundaries: exact fit, empty tail, cursor ahead of the log', async () => {
    const { app } = await chat();
    const done = await createDone(app, 'merhaba');
    const id = done.conversation.id;
    const all = (await readEventLog(app, 'conversation', id)).items;
    const last = app.studio.bus.lastSequence;
    const page = async (query: string) =>
      EventPageResponse.parse(
        (await get(app, `/api/event-log?scope=conversation&id=${id}${query}`)).json(),
      );

    // A page that ends exactly on the last event has no more.
    const exact = await page(`&limit=${all.length}`);
    expect(exact).toMatchObject({ hasMore: false, lastSequence: last, resyncRequired: false });
    expect(exact.items).toHaveLength(all.length);
    // One short: there is more, and the cursor is the last item of the page.
    const short = await page(`&limit=${all.length - 1}`);
    expect(short).toMatchObject({
      hasMore: true,
      lastSequence: all[all.length - 2]!.sequence,
    });
    expect(await page(`&after=${short.lastSequence}&limit=1`)).toMatchObject({
      items: [all[all.length - 1]],
      hasMore: false,
      lastSequence: last,
    });
    // At the end of the log: nothing, and nothing to resync.
    expect(await page(`&after=${last}`)).toEqual({
      items: [],
      lastSequence: last,
      hasMore: false,
      resyncRequired: false,
    });
    // Ahead of the log (a cursor from another data directory): like the stream's hello.
    expect(await page(`&after=${last + 1}`)).toEqual({
      items: [],
      lastSequence: last,
      hasMore: false,
      resyncRequired: true,
    });
    expect(app.studio.bus.replayAfter(last + 1).gap).toBe(true);
    // Reading never writes.
    expect(app.studio.bus.lastSequence).toBe(last);
  });

  it('a cursor older than the retained history asks for a resync, like resumeFrom', async () => {
    const { app } = await chat({ eventBufferSize: 2 });
    const done = await createDone(app, 'merhaba');
    await sendDone(app, done.conversation.id, 'devam');
    const id = done.conversation.id;
    const before = (await readEventLog(app, 'conversation', id)).items;
    const last = app.studio.bus.lastSequence;
    const kept = 3;
    expect(app.studio.stores.events.prune(kept)).toBeGreaterThan(0);
    const oldest = last - kept + 1;
    const page = async (after: number) =>
      EventPageResponse.parse(
        (await get(app, `/api/event-log?scope=conversation&id=${id}&after=${after}`)).json(),
      );

    // Events between the cursor and the oldest kept one are gone: resync, as the stream says.
    const stale = await page(oldest - 2);
    expect(app.studio.bus.replayAfter(oldest - 2).gap).toBe(true);
    expect(stale.resyncRequired).toBe(true);
    expect(stale.items).toEqual(before.filter((e) => e.sequence >= oldest));
    expect(stale.lastSequence).toBe(last);
    // A cursor the log still covers is served without one.
    expect(await page(oldest - 1)).toMatchObject({ resyncRequired: false });
    expect(app.studio.bus.replayAfter(oldest - 1).gap).toBe(false);
    // No cursor: the retained history, no stale state to resync.
    const fresh = await page(0);
    expect(fresh.resyncRequired).toBe(false);
    expect(fresh.items).toEqual(stale.items);
  });

  it('a stored event that no longer matches the contract is left out and flagged', async () => {
    const { app } = await chat();
    const done = await createDone(app, 'merhaba');
    const id = done.conversation.id;
    const all = (await readEventLog(app, 'conversation', id)).items;
    app.studio.database.sqlite
      .prepare(
        `UPDATE events SET event_json = json_set(event_json, '$.type', 'gone.type') WHERE sequence = ?`,
      )
      .run(all[1]!.sequence);
    const page = EventPageResponse.parse(
      (await get(app, `/api/event-log?scope=conversation&id=${id}`)).json(),
    );
    expect(page.resyncRequired).toBe(true);
    expect(page.items).toEqual(all.filter((_, index) => index !== 1));
  });

  it('unknown ids are 404, invalid queries 400', async () => {
    const r = await rig();
    const runId = await busyRun(r);
    for (const scope of ['conversation', 'run', 'agentRun'])
      expectApiError(await get(r.app, `/api/event-log?scope=${scope}&id=nope`), 404, 'not_found');
    // A run id is not a conversation id.
    expectApiError(
      await get(r.app, `/api/event-log?scope=conversation&id=${runId}`),
      404,
      'not_found',
    );
    for (const query of [
      `scope=run&id=${runId}&limit=0`,
      `scope=run&id=${runId}&limit=501`,
      `scope=run&id=${runId}&limit=abc`,
      `scope=run&id=${runId}&after=-1`,
      `scope=run&id=${runId}&after=1.5`,
      `scope=step&id=${runId}`,
      `scope=run`,
      `id=${runId}`,
    ])
      expectApiError(await get(r.app, `/api/event-log?${query}`), 400, 'validation_failed');
    expect((await get(r.app, `/api/event-log?scope=run&id=${runId}&limit=500`)).statusCode).toBe(
      200,
    );
  });

  it('migration 0006 fills the scope columns of events recorded earlier and indexes them', async () => {
    // A FAZ 4 database: migrations 0001–0005 only, with events of every scoped family.
    const dataDir = tempDir();
    const upTo5 = path.join(tempDir(), 'migrations');
    cpSync(MIGRATIONS_DIR, upTo5, { recursive: true });
    for (const file of readdirSync(upTo5)) if (file >= '0006') rmSync(path.join(upTo5, file));
    const before = openDatabase(dataDir, upTo5);
    const old = (
      sequence: number,
      type: string,
      payload: object,
      envelope: { sessionId?: string; runId?: string } = {},
    ): void => {
      const event = {
        v: 1,
        id: `old-${sequence}`,
        timestamp: '2026-12-01T10:00:00.000Z',
        sequence,
        sessionId: envelope.sessionId ?? null,
        runId: envelope.runId ?? null,
        agentId: null,
        stepId: null,
        type,
        payload,
      };
      before.sqlite
        .prepare(
          'INSERT INTO events (sequence, id, type, session_id, timestamp, event_json) VALUES (?, ?, ?, ?, ?, ?)',
        )
        .run(sequence, event.id, type, event.sessionId, event.timestamp, JSON.stringify(event));
    };
    const state = { state: 'running', pausePending: false, result: null };
    old(1, 'run.created', { runId: 'r1', conversationId: 'c1' }, { sessionId: 'c1', runId: 'r1' });
    old(
      2,
      'run.state',
      { runId: 'r1', conversationId: 'c1', ...state },
      { sessionId: 'c1', runId: 'r1' },
    );
    old(
      3,
      'agent.run.started',
      {
        runId: 'ar1',
        agentId: 'ui-test-expert',
        conversationId: 'c1',
        messageId: 'm1',
        parentRunId: null,
      },
      { sessionId: 'c1', runId: 'ar1' },
    );
    old(
      4,
      'tool.completed',
      { conversationId: 'c1', messageId: 'm1', runId: 'ar1', toolUseId: 't1', tool: 'run.start' },
      { sessionId: 'c1', runId: 'ar1' },
    );
    old(
      5,
      'question.asked',
      { questionId: 'q1', conversationId: 'c1', messageId: 'm1', testRunId: 'r1' },
      { sessionId: 'c1', runId: 'ar1' },
    );
    old(6, 'run.state', { runId: 'r2', conversationId: null, ...state }, { runId: 'r2' });
    old(7, 'conversation.updated', { conversationId: 'c1' }, { sessionId: 'c1' });
    await before.close();

    const after = openDatabase(dataDir);
    onCleanup(() => after.close());
    expect(after.migration.applied.map((m) => m.name)).toContain('event_scopes');
    expect(
      after.sqlite
        .prepare('SELECT sequence, test_run_id, agent_run_id FROM events ORDER BY sequence')
        .all(),
    ).toEqual([
      { sequence: 1, test_run_id: 'r1', agent_run_id: null },
      { sequence: 2, test_run_id: 'r1', agent_run_id: null },
      { sequence: 3, test_run_id: null, agent_run_id: 'ar1' },
      { sequence: 4, test_run_id: null, agent_run_id: 'ar1' },
      { sequence: 5, test_run_id: 'r1', agent_run_id: 'ar1' },
      { sequence: 6, test_run_id: 'r2', agent_run_id: null },
      { sequence: 7, test_run_id: null, agent_run_id: null },
    ]);
    // The old events page by scope, in order, with the FAZ 5 ids read as null.
    const store = new EventStore(after.sqlite);
    expect(store.page('run', 'r1', 0, 10).items.map((e) => e.sequence)).toEqual([1, 2, 5]);
    expect(store.page('agentRun', 'ar1', 0, 10).items.map((e) => e.sequence)).toEqual([3, 4, 5]);
    expect(store.page('conversation', 'c1', 0, 2)).toMatchObject({
      hasMore: true,
      lastSequence: 2,
      resyncRequired: false,
    });
    for (const [column, index] of [
      ['test_run_id', 'events_test_run'],
      ['agent_run_id', 'events_agent_run'],
      ['session_id', 'events_session'],
    ]) {
      const plan = after.sqlite
        .prepare(
          `EXPLAIN QUERY PLAN SELECT sequence FROM events WHERE ${column} = ? AND sequence > ? ORDER BY sequence LIMIT 10`,
        )
        .all('x', 0) as Array<{ detail: string }>;
      expect(plan.map((row) => row.detail).join(' ')).toContain(index);
    }
  });
});
