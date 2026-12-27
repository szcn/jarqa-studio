/**
 * FAZ 8 E (K-256): the two endpoints and the event, wired to the real stores (fake browser
 * engine, no model): `GET /api/graphs/:id/live`, `GET /api/conversations/:id/workspace-view`
 * and the ephemeral `workspace.view.suggested`.
 */
import { randomUUID } from 'node:crypto';
import Fastify from 'fastify';
import { describe, expect, it } from 'vitest';
import { GraphLiveView, WorkspaceViewSuggestion } from '@studio/contracts';
import type { ExecutionEvent } from '@studio/contracts';
import { errorHandler } from '../src/errors.ts';
import { createLogger } from '../src/logger.ts';
import { registerWorkspaceViewRoutes } from '../src/routes/workspace-view.ts';
import { createWorkspaceView } from '../src/workspace-view/index.ts';
import { rig, VISIBLE, button } from './execution-fakes.ts';
import type { Rig } from './execution-fakes.ts';
import { FakeGraphs, graph, task, T0 } from './faz8-e-helpers.ts';
import { onCleanup, waitFor } from './helpers.ts';

function conversation(r: Rig): string {
  const id = randomUUID();
  r.app.studio.stores.conversations.insertConversation({
    id,
    title: 'Favoriler',
    providerKind: 'claude-local',
    model: null,
    now: T0,
  });
  return id;
}

const view = async (r: Rig, conversationId: string) => {
  const res = await r.app.inject({
    method: 'GET',
    url: `/api/conversations/${conversationId}/workspace-view`,
  });
  expect(res.statusCode, res.body).toBe(200);
  return WorkspaceViewSuggestion.parse(res.json());
};

/** The same module over the rig's stores, with a graph reader (package A's role) and routes. */
async function withGraphs(r: Rig, graphs: FakeGraphs) {
  const { studio } = r.app;
  const wv = createWorkspaceView({
    sqlite: studio.database.sqlite,
    bus: studio.bus,
    eventStore: studio.stores.events,
    agentRuns: studio.agents.runs,
    execution: studio.execution,
    logger: await createLogger({ level: 'silent' }),
  });
  wv.useGraphs(graphs);
  const app = Fastify();
  app.setErrorHandler(errorHandler);
  registerWorkspaceViewRoutes(
    app,
    wv,
    (id) => studio.stores.conversations.getConversation(id) !== undefined,
  );
  onCleanup(() => app.close());
  return { wv, app };
}

describe('FAZ 8 E endpoints', () => {
  it('404s for an unknown graph and conversation; idle for a quiet conversation', async () => {
    const r = await rig();
    for (const url of ['/api/graphs/g-none/live', '/api/conversations/c-none/workspace-view']) {
      const res = await r.app.inject({ method: 'GET', url });
      expect(res.statusCode).toBe(404);
      expect(res.json()).toMatchObject({ error: { code: 'not_found' } });
    }
    const c = conversation(r);
    expect(await view(r, c)).toMatchObject({
      conversationId: c,
      view: 'idle',
      reason: 'no_activity',
      panels: [],
    });
  });

  it('follows a real run: UI execution, then the failed assertion; the event is never logged', async () => {
    const r = await rig();
    const c = conversation(r);
    const announced: Array<{ event: ExecutionEvent; ephemeral: boolean }> = [];
    r.app.studio.bus.subscribe((event, delivery) => {
      if (event.type === 'workspace.view.suggested')
        announced.push({ event, ephemeral: delivery.ephemeral });
    });
    const caller = r.caller({ conversationId: c });
    const runId = await r.startRun({ conversationId: c, agentRunId: caller.agentRunId });
    await waitFor(() => announced.some((a) => a.event.payload && 'view' in a.event.payload));
    const live = await view(r, c);
    expect(live).toMatchObject({ view: 'ui_execution', reason: 'run_started', source: 'rules' });
    expect(live.panels.map((p) => [p.kind, p.target])).toEqual([
      ['live_browser', { runId }],
      ['execution_timeline', { runId }],
    ]);

    r.browser.onAssert = () => ({ status: 'failed', reason: 'görünmüyor' });
    const run = { ...caller, conversationId: c };
    await r.tools.beginCase(
      runId,
      {
        title: 'Favori',
        kind: 'ui',
        technique: 'positive',
        requirement: null,
        expected: 'Görünür',
      },
      run,
    );
    await r.tools.open(runId, '/favorites', run);
    await r.tools.act(runId, { action: 'click', target: button('Favori') }, run);
    await r.tools.assertUi(runId, { description: 'Favori görünür', spec: VISIBLE }, run);
    await waitFor(() =>
      announced.some((a) => (a.event.payload as { view?: string }).view === 'failure'),
    );
    const failed = await view(r, c);
    expect(failed).toMatchObject({ view: 'failure', reason: 'assertion_failed' });
    expect(failed.panels[0]).toMatchObject({
      kind: 'failure_analysis',
      target: { runId, caseId: expect.any(String), assertionId: expect.any(String) },
    });

    expect(announced.every((a) => a.ephemeral && a.event.sessionId === c)).toBe(true);
    const logged = r.app.studio.stores.events.page('conversation', c, 0, 500).items;
    expect(logged.map((e) => e.type)).toContain('run.assertion.recorded');
    expect(logged.map((e) => e.type)).not.toContain('workspace.view.suggested');
  });

  it('serves the live graph view from the real run and agent-run records', async () => {
    const r = await rig();
    const c = conversation(r);
    const caller = r.caller({ conversationId: c });
    const runId = await r.startRun({ conversationId: c, agentRunId: caller.agentRunId });
    await r.tools.beginCase(
      runId,
      {
        title: 'Favori',
        kind: 'ui',
        technique: 'positive',
        requirement: null,
        expected: 'Görünür',
      },
      caller,
    );
    await r.tools.open(runId, '/favorites', caller);
    await r.tools.screenshot(runId, { title: 'favoriler', fullPage: false }, caller);
    r.browser.sessions.at(-1)!.emitFrame();

    const graphs = new FakeGraphs().add(
      graph(
        [
          task('ui', { status: 'running', testRunId: runId, startedAt: T0 }),
          task('report', { dependsOn: ['ui'], status: 'pending', waitingOn: 'dependencies' }),
        ],
        { id: 'g-live', conversationId: c },
      ),
    );
    const { app } = await withGraphs(r, graphs);
    const res = await app.inject({ method: 'GET', url: '/api/graphs/g-live/live' });
    expect(res.statusCode, res.body).toBe(200);
    const live = GraphLiveView.parse(res.json());
    const evidence = r.execution.runs.evidence(runId, {}).length;
    expect(evidence).toBeGreaterThan(0);
    expect(live.tasks[0]).toMatchObject({
      taskId: 'ui',
      testRunId: runId,
      evidenceCount: evidence,
      browser: { open: true, frameSequence: r.execution.runs.frame(runId)!.sequence },
      currentStep: r.execution.runs.get(runId).currentStep,
    });
    expect(live.tasks[1]).toMatchObject({ waitingFor: ['ui'], evidenceCount: 0 });
    expect((await app.inject({ method: 'GET', url: '/api/graphs/g-x/live' })).statusCode).toBe(404);
    const suggestion = await app.inject({
      method: 'GET',
      url: `/api/conversations/${c}/workspace-view`,
    });
    expect(WorkspaceViewSuggestion.parse(suggestion.json())).toMatchObject({
      view: 'ui_execution',
    });
  });
});
