import { describe, expect, it } from 'vitest';
import { RunStepListResponse, TestRunDetailResponse } from '@studio/contracts';
import type { ExecutionEvent, ServerMessage } from '@studio/contracts';
import type { FastifyInstance } from 'fastify';
import { agentChat, byAgent } from './agent-helpers.ts';
import { connect, create, createDone, idle, ofType } from './chat-helpers.ts';
import { CASE, FakeBrowser, FakeHttp, gate, rig, VISIBLE } from './execution-fakes.ts';
import { ask, BEGIN, executionAgents, get, lastQuestion, RUN_BASE, START } from './faz5-helpers.ts';
import { deferred, heldEcho } from './fake-provider.ts';
import type { ScriptedProvider } from './fake-provider.ts';
import { listen, waitFor } from './helpers.ts';

/** Everything a read or a reconnect could disturb, as numbers. */
function fingerprint(
  app: FastifyInstance,
  provider: ScriptedProvider | null,
  browser: FakeBrowser,
  http: FakeHttp,
) {
  const sqlite = app.studio.database.sqlite;
  const rows = (table: string): number =>
    (sqlite.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n;
  return {
    // Every write on the connection, whatever the table.
    databaseChanges: (sqlite.prepare('SELECT total_changes() AS n').get() as { n: number }).n,
    lastSequence: app.studio.bus.lastSequence,
    modelCalls: provider?.calls.length ?? 0,
    modelCallsRunning: provider?.running ?? 0,
    toolResults: provider?.toolResults.length ?? 0,
    browserCalls: browser.calls.length,
    browserSessions: browser.sessions.length,
    httpRequests: http.requests.length,
    steps: rows('run_steps'),
    assertions: rows('assertions'),
    evidence: rows('evidence'),
    testRuns: rows('test_runs'),
    agentRuns: rows('agent_runs'),
    messages: rows('messages'),
    questions: rows('agent_questions'),
  };
}

/** Every GET route the server registered, as a path template (`/api/test-runs/:id/steps`). */
function getRoutes(app: FastifyInstance): string[] {
  const stack: string[] = [];
  const routes: string[] = [];
  for (const line of app.printRoutes({ commonPrefix: false }).split('\n')) {
    const match = /^((?:[│ ] {3})*)[├└]── (\S+) \(([^)]*)\)$/.exec(line);
    if (!match) continue;
    const depth = match[1]!.length / 4;
    stack.length = depth;
    stack.push(match[2]!);
    if (match[3]!.split(', ').includes('GET')) routes.push(stack.join(''));
  }
  return routes;
}

interface Ids {
  conversationId: string;
  messageId: string;
  runId: string;
  agentRunId: string;
  questionId: string;
  evidenceId: string;
  textEvidenceId: string;
}

/** Concrete URLs for a route template: real ids, plus the query a route needs. */
function urlsFor(template: string, ids: Ids): string[] {
  const owner = template.split('/')[2]!;
  const id =
    {
      conversations: ids.conversationId,
      'test-runs': ids.runId,
      'agent-runs': ids.agentRunId,
      agents: 'ui-test-expert',
      questions: ids.questionId,
      evidence: ids.evidenceId,
      drafts: 'new-conversation',
      'workspace-drafts': 'nope',
    }[owner] ?? 'nope';
  const path = template
    .replace(':scope', `workspace:${ids.conversationId}`)
    .replace(':messageId', ids.messageId)
    .replace(':kind', 'skill')
    .replace(':other', ids.runId)
    .replace(':name', 'form-validation')
    .replace(':revision', '1')
    .replace(':key', 'DEMO-1')
    .replace(':id', id);
  if (path.includes('/:')) throw new Error(`unresolved parameter in ${template}`);
  const variants: Record<string, string[]> = {
    '/api/event-log': [
      `?scope=conversation&id=${ids.conversationId}`,
      `?scope=conversation&id=${ids.conversationId}&after=3&limit=2`,
      `?scope=run&id=${ids.runId}`,
      `?scope=agentRun&id=${ids.agentRunId}`,
    ],
    '/api/agent-runs': ['', `?conversationId=${ids.conversationId}`],
    '/api/test-runs': [
      '',
      `?conversationId=${ids.conversationId}`,
      '?q=başla&phase=live&result=none&includeTotal=1&limit=1',
    ],
    '/api/test-runs/:id/report.html': ['', '?download=1'],
    '/api/test-runs/:id/rerun-plan': ['', '?scope=failed&allowSideEffects=1'],
    '/api/skills/:name/diff': ['?from=1&to=1'],
    '/api/agents/:id/diff': ['?from=1&to=1'],
    '/api/skills/:name/file': ['?path=SKILL.md'],
    '/api/test-runs/:id/steps': ['', '?after=0&limit=1'],
    '/api/test-runs/:id/evidence': ['', '?limit=1'],
    '/api/evidence/:id/content': ['', '?download=1'],
    '/api/preferences/:scope': [''],
    '/api/conversations/:id/messages': ['', '?limit=1'],
  };
  const urls = (variants[template] ?? ['']).map((query) => path + query);
  if (template === '/api/preferences/:scope') urls.push('/api/preferences/app');
  if (template === '/api/evidence/:id/content')
    urls.push(`/api/evidence/${ids.textEvidenceId}/content?offset=0&limit=64`);
  return urls;
}

/** An agent conversation that drove the REAL engine (fake browser and HTTP) and now waits. */
async function liveWorkspace() {
  const browser = new FakeBrowser();
  const http = new FakeHttp();
  const built = await agentChat({
    agents: executionAgents(),
    execution: { browser, http, probe: () => Promise.resolve(true) },
  });
  const { app, provider } = built;
  await app.ready();
  await app.studio.execution.environments.create({
    name: 'Mağaza',
    baseUrl: RUN_BASE,
    extraOrigins: [],
    kind: 'test',
    allowWrites: true,
  });
  provider.script = byAgent(provider, {
    'ui-test-expert': (input) =>
      input.prompt.includes('başla')
        ? [
            START,
            BEGIN,
            { tool: 'browser.open', args: { url: `${RUN_BASE}/login` } },
            {
              tool: 'browser.assert',
              args: {
                description: 'çıkış düğmesi görünür',
                assertion: VISIBLE,
              },
            },
            {
              tool: 'http.request',
              args: {
                description: 'Liste',
                request: { method: 'GET', url: '/api/items' },
                assertions: [{ type: 'status', expected: 200 }],
              },
            },
            ask([{ text: 'Hangi hesap?' }]),
            { text: 'Yanıtınızı bekliyorum.' },
          ]
        : [{ text: 'sürdürdüm' }],
  });
  const first = await createDone(app, 'başla', { agentId: 'ui-test-expert' });
  const conversationId = first.conversation.id;
  const question = await lastQuestion(app, conversationId);
  const runId = question.testRunId!;
  expect(runId, JSON.stringify(provider.toolResults)).toEqual(expect.any(String));
  browser.sessions[0]!.emitFrame();
  const evidence = app.studio.execution.runs.evidence(runId, {});
  const ids: Ids = {
    conversationId,
    messageId: first.assistantMessage.id,
    runId,
    agentRunId: ofType(built.events, 'agent.run.started')[0]!.payload.runId,
    questionId: question.id,
    evidenceId: evidence[0]!.id,
    textEvidenceId: evidence.find((item) => item.mediaType.includes('json'))!.id,
  };
  return { ...built, browser, http, ids };
}

describe('reconnect safety: reading never runs anything', () => {
  it('every GET route, repeated, starts no model call, no tool call and no test step', async () => {
    const world = await liveWorkspace();
    const { app, provider, browser, http, ids } = world;
    const detail = TestRunDetailResponse.parse(
      (await get(app, `/api/test-runs/${ids.runId}`)).json(),
    );
    expect(detail.run.state).toBe('waiting_for_input');
    const steps = RunStepListResponse.parse(
      (await get(app, `/api/test-runs/${ids.runId}/steps`)).json(),
    ).items;
    expect(steps.length).toBeGreaterThanOrEqual(3);

    const routes = getRoutes(app).filter((route) => route !== '/api/events');
    // The inventory is complete: a GET route added later is exercised here without being listed.
    expect(routes.length).toBeGreaterThanOrEqual(38);
    expect(routes).toEqual(
      expect.arrayContaining([
        '/api/event-log',
        '/api/test-runs/:id/summary',
        '/api/test-runs/:id/frame',
        '/api/evidence/:id/content',
        '/api/conversations/:id/workspace',
        '/api/questions/:id',
        '/api/providers',
      ]),
    );
    const before = fingerprint(app, provider, browser, http);
    const discoveries = provider.discoverCount;

    const statuses = new Map<string, number>();
    for (let round = 0; round < 3; round += 1)
      for (const route of routes)
        for (const url of urlsFor(route, ids)) {
          const res = await get(app, url);
          expect(res.statusCode, `${url}: ${res.body.slice(0, 200)}`).toBeLessThan(500);
          statuses.set(url, res.statusCode);
        }
    expect(fingerprint(app, provider, browser, http)).toEqual(before);
    expect(provider.discoverCount).toBe(discoveries);
    // The requests really reached the data: these are answers, not 404s.
    const ok = [...statuses].filter(([, status]) => status === 200).map(([url]) => url);
    expect(ok).toEqual(
      expect.arrayContaining([
        `/api/conversations/${ids.conversationId}`,
        `/api/conversations/${ids.conversationId}/workspace`,
        `/api/conversations/${ids.conversationId}/messages/${ids.messageId}`,
        `/api/test-runs/${ids.runId}`,
        `/api/test-runs/${ids.runId}/steps`,
        `/api/test-runs/${ids.runId}/assertions`,
        `/api/test-runs/${ids.runId}/evidence`,
        `/api/test-runs/${ids.runId}/summary`,
        `/api/test-runs/${ids.runId}/frame`,
        `/api/test-runs/${ids.runId}/report`,
        `/api/test-runs/${ids.runId}/report.json`,
        `/api/test-runs/${ids.runId}/report.html`,
        `/api/test-runs/${ids.runId}/snapshot`,
        `/api/test-runs/${ids.runId}/report/narrative`,
        `/api/test-runs/${ids.runId}/rerun-plan`,
        '/api/test-runs/facets',
        '/api/test-runs?q=başla&phase=live&result=none&includeTotal=1&limit=1',
        `/api/test-runs/${ids.runId}/instructions`,
        `/api/evidence/${ids.evidenceId}/content`,
        `/api/evidence/${ids.textEvidenceId}/content?offset=0&limit=64`,
        `/api/agent-runs/${ids.agentRunId}`,
        `/api/questions/${ids.questionId}`,
        `/api/event-log?scope=run&id=${ids.runId}`,
        `/api/event-log?scope=agentRun&id=${ids.agentRunId}`,
        `/api/preferences/workspace:${ids.conversationId}`,
        '/api/providers',
        '/api/agents',
        '/api/skills',
      ]),
    );
    expect(ok.length).toBeGreaterThanOrEqual(40);

    // The run is exactly where it was: still waiting, same steps, the question still open.
    // (The fake browser stamps a fresh `capturedAt` on every read of its frame.)
    const again = TestRunDetailResponse.parse(
      (await get(app, `/api/test-runs/${ids.runId}`)).json(),
    );
    expect({ ...again, frame: { ...again.frame, capturedAt: null } }).toEqual({
      ...detail,
      frame: { ...detail.frame, capturedAt: null },
    });
    expect(
      RunStepListResponse.parse((await get(app, `/api/test-runs/${ids.runId}/steps`)).json()).items,
    ).toEqual(steps);
    expect((await lastQuestion(app, ids.conversationId)).status).toBe('open');
  });

  it('reconnecting the stream, with any resume point, replays events and runs nothing', async () => {
    const world = await liveWorkspace();
    const { app, provider, browser, http, ids } = world;
    const port = await listen(app);
    const last = app.studio.bus.lastSequence;
    const before = fingerprint(app, provider, browser, http);

    const replays: ExecutionEvent[][] = [];
    for (const query of [
      '',
      '?resumeFrom=0',
      '?resumeFrom=0',
      `?resumeFrom=${Math.floor(last / 2)}`,
      `?resumeFrom=${last}`,
      `?resumeFrom=${last + 50}`,
      '?resumeFrom=0',
    ]) {
      const client = await connect(port, query);
      await waitFor(() => client.messages.length >= 1);
      const hello = client.messages[0] as Extract<ServerMessage, { kind: 'hello' }>;
      expect(hello).toMatchObject({ kind: 'hello', lastSequence: last });
      expect(hello.resyncRequired).toBe(query === `?resumeFrom=${last + 50}`);
      if (query === '?resumeFrom=0') {
        await waitFor(() => client.events().length === last);
        replays.push(client.events());
      }
      // The page reads its state again after connecting, as the web client does.
      await get(app, `/api/conversations/${ids.conversationId}`);
      await get(app, `/api/conversations/${ids.conversationId}/workspace`);
      await get(app, `/api/test-runs/${ids.runId}`);
      await get(app, `/api/event-log?scope=conversation&id=${ids.conversationId}`);
      client.socket.close();
      await waitFor(() => client.socket.readyState === client.socket.CLOSED);
    }
    // Replaying is deterministic: the same events, in the same order, every time.
    expect(replays).toHaveLength(3);
    expect(replays[1]).toEqual(replays[0]);
    expect(replays[2]).toEqual(replays[0]);
    expect(replays[0]!.map((e) => e.sequence)).toEqual(
      Array.from({ length: last }, (_, i) => i + 1),
    );
    expect(fingerprint(app, provider, browser, http)).toEqual(before);
    // The test's collector + the snapshot recorder + the Jira run linker + the review watcher
    // + the graph scheduler's task run watcher (K-265) + the Workspace Agent (FAZ 8 E, K-256)
    // + Slack's thread follower (K-438).
    // The server lets go of a socket a moment after the client sees it closed: a loaded machine
    // shows that moment, a real leak never comes down to seven.
    await waitFor(() => app.studio.bus.subscriberCount === 7);
    expect(app.studio.bus.subscriberCount).toBe(7);
  });

  it('reconnecting while an answer streams does not start a second one', async () => {
    const world = await agentChat();
    const { app, provider, events } = world;
    const port = await listen(app);
    const release = deferred();
    provider.script = heldEcho(provider, release.promise);
    const sent = await create(app, 'uzun bir soru');
    const id = sent.conversation.id;
    await waitFor(() => provider.running === 1);

    for (let attempt = 0; attempt < 5; attempt += 1) {
      const client = await connect(port, '?resumeFrom=0');
      await waitFor(() => client.messages.length >= 1);
      for (const url of [
        `/api/conversations/${id}`,
        `/api/conversations/${id}/messages`,
        `/api/conversations/${id}/messages/${sent.assistantMessage.id}`,
        `/api/conversations/${id}/workspace`,
        `/api/event-log?scope=conversation&id=${id}`,
        '/api/providers',
      ])
        expect((await get(app, url)).statusCode, url).toBe(200);
      client.socket.terminate();
    }
    expect(provider.calls).toHaveLength(1);
    expect(provider.maxRunning).toBe(1);
    release.resolve();
    await idle(app, id);
    expect(provider.calls).toHaveLength(1);
    expect(ofType(events, 'message.started')).toHaveLength(1);
    expect(ofType(events, 'message.completed')).toHaveLength(1);
  });

  it('reading a run in the middle of a step neither repeats nor loses the step', async () => {
    const r = await rig();
    const port = await listen(r.app);
    const caller = r.caller();
    const runId = await r.startRun(caller);
    await r.tools.beginCase(runId, CASE, caller);
    await r.tools.open(runId, '/', caller);

    // A browser action that is still running when the page reloads.
    const hold = gate();
    r.browser.hold = hold;
    const acting = r.tools.act(
      runId,
      { action: 'click', target: { locator: { role: 'button', name: 'Giriş yap' } } },
      caller,
    );
    await waitFor(() => r.browser.calls.some((call) => call.startsWith('act')));
    const before = fingerprint(r.app, null, r.browser, r.http);
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const client = await connect(port, '?resumeFrom=0');
      await waitFor(() => client.messages.length >= 1);
      for (const path of ['', '/steps', '/assertions', '/evidence', '/summary', '/instructions'])
        expect((await get(r.app, `/api/test-runs/${runId}${path}`)).statusCode, path).toBe(200);
      expect((await get(r.app, `/api/event-log?scope=run&id=${runId}`)).statusCode).toBe(200);
      client.socket.terminate();
    }
    expect(fingerprint(r.app, null, r.browser, r.http)).toEqual(before);

    hold.open();
    await acting;
    await r.tools.assertUi(runId, { description: 'ok', spec: VISIBLE }, caller);
    await r.tools.finish(runId, { summary: 'bitti' }, caller);

    const steps = RunStepListResponse.parse(
      (await get(r.app, `/api/test-runs/${runId}/steps`)).json(),
    ).items;
    // One step per tool call: nothing ran twice, nothing is missing.
    expect(steps.map((step) => step.index)).toEqual(steps.map((_, index) => index));
    expect(steps.filter((step) => step.tool === 'browser.act')).toHaveLength(1);
    expect(r.browser.calls.filter((call) => call.startsWith('act'))).toHaveLength(1);
    expect(steps.every((step) => step.status === 'succeeded')).toBe(true);
    // The log agrees with the record: one `running` and one final event per step.
    const stepEvents = ofType(r.events, 'run.step.updated');
    for (const step of steps)
      expect(
        stepEvents.filter((e) => e.payload.stepId === step.id).map((e) => e.payload.status),
      ).toEqual(['running', 'succeeded']);
  });
});
