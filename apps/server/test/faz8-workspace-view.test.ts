/**
 * FAZ 8 E (K-256): the live graph view builder, the Workspace Agent's view rules, the suggestion
 * lifetime and the `workspace.view.suggested` event, all against fake ports.
 */
import { describe, expect, it } from 'vitest';
import {
  GraphLiveView,
  WORKSPACE_VIEW_PANELS,
  WORKSPACE_VIEW_SUGGESTION_TTL_MS,
  WORKSPACE_VIEW_TRIGGER_EVENTS,
  WorkspacePanel,
  WorkspaceViewKind,
  WorkspaceViewSuggestion,
} from '@studio/contracts';
import type { ExecutionEvent, ExecutionEventInput, TaskGraph } from '@studio/contracts';
import { EventBus } from '../src/events/bus.ts';
import { WorkspaceAgent } from '../src/workspace-view/agent.ts';
import { buildGraphLiveView } from '../src/workspace-view/live.ts';
import { NO_GRAPHS } from '../src/workspace-view/ports.ts';
import {
  deriveView,
  emptyFacts,
  FOLD_EVENT_TYPES,
  foldEvent,
  panelsFor,
} from '../src/workspace-view/rules.ts';
import type { DerivedView } from '../src/workspace-view/rules.ts';
import { createLogger } from '../src/logger.ts';
import {
  at,
  call,
  eventMaker,
  FakeGraphs,
  FakeRuns,
  graph,
  inputs,
  MemoryLog,
  SHA,
  T0,
  task,
} from './faz8-e-helpers.ts';

const C = 'c-1';
const logger = await createLogger({ level: 'silent' });
const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

/* ------------------------------------------------------------------ live view */

describe('GraphLiveView builder', () => {
  function world() {
    const runs = new FakeRuns();
    runs.agentRuns.set('ar-ui-1', {
      id: 'ar-ui-1',
      status: 'failed',
      startedAt: at(0),
      finishedAt: at(5),
      toolCalls: [call('browser.open', 'completed', at(1)), call('browser.act', 'failed', at(2))],
    });
    runs.agentRuns.set('ar-ui-2', {
      id: 'ar-ui-2',
      status: 'running',
      startedAt: at(6),
      finishedAt: null,
      toolCalls: [call('browser.assert', 'running', at(8)), call('skill.read', 'denied', at(7))],
    });
    runs.agentRuns.set('ar-api', {
      id: 'ar-api',
      status: 'running',
      startedAt: at(3),
      finishedAt: null,
      toolCalls: [call('http.request', 'completed', at(4))],
    });
    runs.testRuns.set('tr-ui', {
      run: { id: 'tr-ui', state: 'running', result: null, currentStep: 'Favori düğmesine tıkla' },
      evidenceCount: 7,
      browser: { open: true, frameSequence: 42 },
    });
    runs.testRuns.set('tr-api', {
      run: { id: 'tr-api', state: 'completed', result: 'passed', currentStep: 'Son adım' },
      evidenceCount: 3,
      browser: { open: false, frameSequence: null },
    });
    const g = graph(
      [
        task('req', {
          kind: 'requirement_analysis',
          agentId: 'requirement-analyst',
          status: 'completed',
          attempts: 1,
          startedAt: at(0),
          finishedAt: at(4),
          durationMs: 3500,
          evidence: { count: 2, ids: ['e-a', 'e-b'] },
          knowledgeRefs: ['K1', 'K2'],
        }),
        task('ui', {
          dependsOn: ['req'],
          status: 'running',
          attempts: 2,
          agentRunIds: ['ar-ui-1', 'ar-ui-2'],
          testRunId: 'tr-ui',
          startedAt: at(6),
          pinnedSkills: [
            { source: 'library', name: 'ui-functional-testing', revision: 3, sha256: SHA },
          ],
        }),
        task('api', {
          agentId: 'api-test-expert',
          status: 'completed',
          verdict: 'passed',
          attempts: 1,
          agentRunIds: ['ar-api'],
          testRunId: 'tr-api',
          startedAt: at(3),
          finishedAt: at(9),
        }),
        task('report', {
          dependsOn: ['ui', 'api'],
          kind: 'reporting',
          agentId: 'evidence-report-analyst',
          status: 'pending',
          waitingOn: 'dependencies',
        }),
      ],
      { startedAt: at(0) },
    );
    return { runs, g };
  }

  it('joins each task with its own runs, evidence and browser, and validates', () => {
    const { runs, g } = world();
    const view = buildGraphLiveView(g, runs, new Date(at(20)));
    expect(GraphLiveView.parse(view)).toEqual(view);
    expect(view).toMatchObject({
      graphId: 'g-1',
      status: 'running',
      revision: 4,
      asOf: at(20),
      conversationId: 'c-1',
      elapsedMs: 20_000,
      counts: { total: 4, running: 1, completed: 2, pending: 1 },
    });
    expect(view.edges).toHaveLength(3);
    const [req, ui, api, report] = view.tasks;
    expect(ui).toMatchObject({
      taskId: 'ui',
      agentId: 'ui-test-expert',
      status: 'running',
      agentRunId: 'ar-ui-2',
      testRunId: 'tr-ui',
      evidenceCount: 7,
      browser: { open: true, frameSequence: 42 },
      currentStep: 'Favori düğmesine tıkla',
      attempts: 2,
      elapsedMs: 14_000,
      title: 'Görev ui',
      kind: 'execution',
      skills: [{ name: 'ui-functional-testing', revision: 3 }],
      waitingFor: [],
    });
    // Both attempts' tool calls, the newest call last; nothing from another task's run.
    expect(ui!.toolCalls).toEqual({
      total: 4,
      running: 1,
      failed: 1,
      denied: 1,
      last: { tool: 'browser.assert', status: 'running', startedAt: at(8) },
    });
    expect(api).toMatchObject({
      evidenceCount: 3,
      verdict: 'passed',
      browser: { open: false, frameSequence: null },
      currentStep: null, // the run ended
      elapsedMs: 6000,
      toolCalls: { total: 1, last: { tool: 'http.request' } },
    });
    // No test run: the graph's own evidence count; recorded duration wins over timestamps.
    expect(req).toMatchObject({
      evidenceCount: 2,
      knowledgeRefs: ['K1', 'K2'],
      elapsedMs: 3500,
      testRunId: null,
      agentRunId: null,
      toolCalls: { total: 0, last: null },
    });
    expect(report).toMatchObject({
      status: 'pending',
      waitingOn: 'dependencies',
      waitingFor: ['ui'],
      elapsedMs: null,
      startedAt: null,
    });
  });

  it('never reports progress it cannot see: unknown runs count zero and no percentage exists', () => {
    const g = graph([
      task('ui', { status: 'running', agentRunIds: ['gone'], testRunId: 'gone', startedAt: T0 }),
    ]);
    const view = buildGraphLiveView(g, new FakeRuns(), new Date(at(1)));
    expect(view.tasks[0]).toMatchObject({
      toolCalls: { total: 0, running: 0, failed: 0, denied: 0, last: null },
      evidenceCount: 0,
      browser: { open: false, frameSequence: null },
      currentStep: null,
    });
    expect(JSON.stringify(view)).not.toMatch(/percent|progress/i);
  });

  it('keeps two agents on the same agent definition apart (ids only, never by agent)', () => {
    const runs = new FakeRuns();
    for (const id of ['a', 'b'])
      runs.testRuns.set(`tr-${id}`, {
        run: { id: `tr-${id}`, state: 'running', result: null, currentStep: `adım ${id}` },
        evidenceCount: id === 'a' ? 1 : 5,
        browser: { open: true, frameSequence: id === 'a' ? 3 : 9 },
      });
    const g = graph([
      task('a', { status: 'running', testRunId: 'tr-a', startedAt: T0 }),
      task('b', { status: 'running', testRunId: 'tr-b', startedAt: T0 }),
    ]);
    const [a, b] = buildGraphLiveView(g, runs, new Date(at(1))).tasks;
    expect([a!.evidenceCount, a!.browser.frameSequence, a!.currentStep]).toEqual([1, 3, 'adım a']);
    expect([b!.evidenceCount, b!.browser.frameSequence, b!.currentStep]).toEqual([5, 9, 'adım b']);
  });
});

/* ------------------------------------------------------------------ rules */

function factsOf(events: ExecutionEventInput[], conversationId = C) {
  const make = eventMaker();
  const facts = emptyFacts(conversationId);
  for (const input of events) foldEvent(facts, make(input));
  return facts;
}

function derive(
  events: ExecutionEventInput[],
  options: { graph?: TaskGraph; runs?: FakeRuns } = {},
): DerivedView {
  const runs = options.runs ?? new FakeRuns();
  return deriveView({
    facts: factsOf(events),
    graph: options.graph,
    signals: (id) => runs.signals(id),
  });
}

const seen = new Set<string>();
function expectView(
  view: DerivedView,
  expected: { view: string; reason: string; source?: string },
  targets: Array<Record<string, string>>,
) {
  seen.add(view.view);
  expect({ view: view.view, reason: view.reason, source: view.source }).toEqual({
    source: 'rules',
    ...expected,
  });
  expect(view.panels.map((p) => p.target)).toEqual(targets);
  // Only registered panels of the view, ids only, each a valid `WorkspacePanel`.
  expect(view.panels.map((p) => p.kind)).toEqual(
    [...WORKSPACE_VIEW_PANELS[view.view]].slice(0, view.panels.length),
  );
  for (const panel of view.panels) expect(WorkspacePanel.parse(panel)).toEqual(panel);
}

describe('Workspace Agent rules (§10)', () => {
  it('idle: nothing happened', () => {
    expectView(derive([]), { view: 'idle', reason: 'no_activity' }, []);
  });

  it('requirement analysis: Jira focus or knowledge activity', () => {
    expectView(derive([inputs.jira(C)]), { view: 'requirement_analysis', reason: 'jira_focus' }, [
      { conversationId: C },
      { conversationId: C },
    ]);
    expectView(
      derive([inputs.jira(C), inputs.knowledge(C)]),
      { view: 'requirement_analysis', reason: 'knowledge_activity' },
      [{ conversationId: C }, { conversationId: C }],
    );
  });

  it('skill generation: a composition in progress, a skill draft, a ready composition', () => {
    expectView(
      derive([inputs.jira(C), inputs.composition(C, 'running')]),
      { view: 'skill_generation', reason: 'composition_started' },
      [{ draftId: 'd-1' }, { draftId: 'd-1' }],
    );
    // Without a draft yet: the composition itself.
    expectView(
      derive([inputs.composition(C, 'needs_resolution', null)]),
      { view: 'skill_generation', reason: 'composition_started' },
      [{ compositionId: 'comp-1' }, { compositionId: 'comp-1' }],
    );
    expectView(
      derive([inputs.jira(C), inputs.draft(C)]),
      { view: 'skill_generation', reason: 'draft_updated' },
      [{ draftId: 'd-2' }, { draftId: 'd-2' }],
    );
    expectView(
      derive([inputs.composition(C, 'ready')]),
      { view: 'skill_generation', reason: 'draft_updated' },
      [{ draftId: 'd-1' }, { draftId: 'd-1' }],
    );
    // A saved draft no longer pulls the view.
    expectView(
      derive([inputs.jira(C), inputs.draft(C), inputs.draft(C, 'saved')]),
      { view: 'requirement_analysis', reason: 'jira_focus' },
      [{ conversationId: C }, { conversationId: C }],
    );
  });

  it('UI and API execution follow the live run’s newest browser/HTTP step', () => {
    const runs = new FakeRuns();
    runs.setSignals('tr-1');
    const events = [inputs.runCreated(C, 'tr-1'), inputs.runState(C, 'tr-1', 'running')];
    expectView(derive(events, { runs }), { view: 'ui_execution', reason: 'run_started' }, [
      { runId: 'tr-1' },
      { runId: 'tr-1' },
    ]);
    runs.setSignals('tr-1', { lastActionKind: 'http' });
    expectView(derive(events, { runs }), { view: 'api_execution', reason: 'run_started' }, [
      { runId: 'tr-1' },
      { runId: 'tr-1' },
    ]);
    // A live run outranks a newer Jira focus.
    expect(derive([...events, inputs.jira(C)], { runs }).view).toBe('api_execution');
  });

  it('failure: a failed assertion in a live run, or a run that ended failed', () => {
    const runs = new FakeRuns();
    runs.setSignals('tr-1', { failedAssertion: { caseId: 'case-1', assertionId: 'as-1' } });
    const live = [inputs.runCreated(C, 'tr-1'), inputs.runState(C, 'tr-1', 'running')];
    expectView(derive(live, { runs }), { view: 'failure', reason: 'assertion_failed' }, [
      { runId: 'tr-1', caseId: 'case-1', assertionId: 'as-1' },
      { runId: 'tr-1', caseId: 'case-1' },
    ]);
    runs.setSignals('tr-1', { state: 'completed', result: 'failed', failedAssertion: null });
    expectView(
      derive([...live, inputs.runState(C, 'tr-1', 'completed', 'failed')], { runs }),
      { view: 'failure', reason: 'run_failed' },
      [{ runId: 'tr-1' }, { runId: 'tr-1' }],
    );
  });

  it('a run the log still calls live but the store ended (crash) is judged by the store', () => {
    const runs = new FakeRuns();
    runs.setSignals('tr-1', { state: 'error', result: null });
    expectView(
      derive([inputs.runCreated(C, 'tr-1'), inputs.runState(C, 'tr-1', 'running')], { runs }),
      { view: 'failure', reason: 'run_failed' },
      [{ runId: 'tr-1' }, { runId: 'tr-1' }],
    );
    // A run the store does not know is not shown at all.
    expectView(
      derive([inputs.runCreated(C, 'tr-x'), inputs.runState(C, 'tr-x', 'running')]),
      { view: 'idle', reason: 'no_activity' },
      [],
    );
  });

  it('completed: the newest ended run passed, unless something newer happened', () => {
    const runs = new FakeRuns();
    runs.setSignals('tr-1', { state: 'completed', result: 'passed' });
    const done = [inputs.runCreated(C, 'tr-1'), inputs.runState(C, 'tr-1', 'completed', 'passed')];
    expectView(
      derive([inputs.jira(C), ...done], { runs }),
      {
        view: 'completed',
        reason: 'run_completed',
      },
      [{ runId: 'tr-1' }, { runId: 'tr-1' }],
    );
    expect(derive([...done, inputs.jira(C)], { runs }).view).toBe('requirement_analysis');
  });

  it('review: in progress first; a submitted review by recency', () => {
    const runs = new FakeRuns();
    runs.setSignals('tr-1', { state: 'running' });
    const live = [inputs.runCreated(C, 'tr-1'), inputs.runState(C, 'tr-1', 'running')];
    expectView(
      derive([...live, inputs.review(C, 'running')], { runs }),
      { view: 'review', reason: 'review_started' },
      [{ reviewId: 'rv-1', runId: 'tr-1' }, { runId: 'tr-1' }],
    );
    runs.setSignals('tr-1', { state: 'completed', result: 'passed' });
    const ended = [...live, inputs.runState(C, 'tr-1', 'completed', 'passed')];
    expectView(
      derive([...ended, inputs.review(C, 'submitted')], { runs }),
      { view: 'review', reason: 'review_submitted' },
      [{ reviewId: 'rv-1', runId: 'tr-1' }, { runId: 'tr-1' }],
    );
  });

  it('parallel execution: two or more active tasks of a live graph', () => {
    const runs = new FakeRuns();
    runs.setSignals('tr-ui');
    const g = graph([
      task('ui', { status: 'running', testRunId: 'tr-ui', viewHint: 'ui_execution' }),
      task('api', { status: 'waiting_for_input' }),
      task('report', { status: 'pending' }),
    ]);
    expectView(
      derive([inputs.runCreated(C, 'tr-ui'), inputs.runState(C, 'tr-ui', 'running')], {
        graph: g,
        runs,
      }),
      { view: 'parallel_execution', reason: 'graph_parallel' },
      [{ graphId: 'g-1' }, { graphId: 'g-1' }],
    );
    // Without package A's store the graph events alone decide.
    expectView(
      derive([
        inputs.graphUpdated(C, 'running'),
        inputs.graphTask(C, 'ui', 'running'),
        inputs.graphTask(C, 'api', 'running'),
      ]),
      { view: 'parallel_execution', reason: 'graph_parallel' },
      [{ graphId: 'g-1' }, { graphId: 'g-1' }],
    );
  });

  it('graph hint: one active task’s viewHint is used when its panels can be filled', () => {
    const g = (hint: TaskGraph['tasks'][number]['viewHint'], testRunId: string | null) =>
      graph([
        task('req', { status: 'completed' }),
        task('api', { status: 'running', testRunId, viewHint: hint }),
      ]);
    expectView(
      derive([], { graph: g('api_execution', 'tr-api') }),
      { view: 'api_execution', reason: 'graph_task_started', source: 'graph_hint' },
      [{ runId: 'tr-api' }, { runId: 'tr-api' }],
    );
    expectView(
      derive([], { graph: g('requirement_analysis', null) }),
      { view: 'requirement_analysis', reason: 'graph_task_started', source: 'graph_hint' },
      [{ conversationId: C }, { conversationId: C }],
    );
    // A hint whose panels need a run that does not exist yet: the graph rule instead.
    expectView(
      derive([], { graph: g('ui_execution', null) }),
      { view: 'parallel_execution', reason: 'graph_parallel' },
      [{ graphId: 'g-1' }, { graphId: 'g-1' }],
    );
    // No hint: the task's live run decides.
    const runs = new FakeRuns();
    runs.setSignals('tr-api', { lastActionKind: 'http' });
    expect(
      derive([inputs.runCreated(C, 'tr-api'), inputs.runState(C, 'tr-api', 'running')], {
        graph: g(null, 'tr-api'),
        runs,
      }),
    ).toMatchObject({ view: 'api_execution', reason: 'run_started', source: 'rules' });
  });

  it('completed graph: its last task run’s report', () => {
    const g = graph(
      [
        task('ui', { status: 'completed', testRunId: 'tr-ui' }),
        task('api', { status: 'completed', testRunId: 'tr-api' }),
        task('report', { status: 'completed' }),
      ],
      { status: 'completed', finishedAt: at(30) },
    );
    expectView(
      derive([inputs.graphUpdated(C, 'completed')], { graph: g }),
      { view: 'completed', reason: 'graph_completed' },
      [{ runId: 'tr-api' }, { runId: 'tr-api' }],
    );
  });

  it('covered every view kind', () => {
    expect([...seen].sort()).toEqual([...WorkspaceViewKind.options].sort());
  });

  it('builds stable panel ids and never more than four panels', () => {
    const a = panelsFor('ui_execution', { runId: 'tr-1' });
    expect(panelsFor('ui_execution', { runId: 'tr-1' })).toEqual(a);
    expect(panelsFor('ui_execution', { runId: 'tr-2' })[0]!.id).not.toBe(a[0]!.id);
    expect(a[0]!.id.length).toBeLessThanOrEqual(64);
    expect(panelsFor('ui_execution', {})).toEqual([]);
  });

  it('folds only the conversation’s own events, in order', () => {
    const make = eventMaker();
    const facts = emptyFacts(C);
    const jira = make(inputs.jira(C));
    foldEvent(facts, make(inputs.jira('c-other')));
    foldEvent(facts, jira);
    expect(facts.jira).toBe(jira.sequence);
    const older = { ...jira, sequence: jira.sequence - 1, type: 'knowledge.usage.changed' };
    foldEvent(facts, older as ExecutionEvent);
    expect(facts.knowledge).toBeNull();
    // The contract's trigger list is the fold list plus failed assertions.
    expect([...WORKSPACE_VIEW_TRIGGER_EVENTS].sort()).toEqual(
      [...FOLD_EVENT_TYPES, 'run.assertion.recorded'].sort(),
    );
  });
});

/* ------------------------------------------------------------------ agent */

describe('Workspace Agent (suggestions and the event)', () => {
  function setup(options: { log?: MemoryLog; runs?: FakeRuns; graphs?: FakeGraphs } = {}) {
    const log = options.log ?? new MemoryLog();
    const bus = new EventBus({ store: log });
    const runs = options.runs ?? new FakeRuns();
    const clock = { now: Date.parse(T0) };
    const agent = new WorkspaceAgent({
      bus,
      events: log,
      runs,
      graphs: () => options.graphs ?? NO_GRAPHS,
      logger,
      now: () => clock.now,
    });
    const announced: Array<{ event: ExecutionEvent; ephemeral: boolean }> = [];
    bus.subscribe((event, delivery) => {
      if (event.type === 'workspace.view.suggested')
        announced.push({ event, ephemeral: delivery.ephemeral });
    });
    return { log, bus, runs, clock, agent, announced };
  }

  it('announces a changed view once, ephemerally, and serves the same suggestion over REST', async () => {
    const { bus, log, agent, announced } = setup();
    const jira = bus.publish(inputs.jira(C));
    bus.publish(inputs.jira(C)); // same tick: one derivation
    expect(announced).toEqual([]);
    await tick();
    expect(announced).toHaveLength(1);
    const { event, ephemeral } = announced[0]!;
    expect(ephemeral).toBe(true);
    expect(event.sessionId).toBe(C);
    expect(event.payload).toMatchObject({
      conversationId: C,
      view: 'requirement_analysis',
      source: 'rules',
      reason: 'jira_focus',
      basedOnSequence: jira.sequence + 1,
    });
    // Not recorded: no log entry, no sequence of its own.
    expect(log.events.map((e) => e.type)).not.toContain('workspace.view.suggested');
    expect(event.sequence).toBe(bus.lastSequence);

    const suggestion = WorkspaceViewSuggestion.parse(agent.suggestion(C));
    expect(suggestion.id).toBe((event.payload as { suggestionId: string }).suggestionId);
    expect(Date.parse(suggestion.expiresAt) - Date.parse(suggestion.createdAt)).toBe(
      WORKSPACE_VIEW_SUGGESTION_TTL_MS,
    );
    expect(suggestion.activePanelId).toBe(suggestion.panels[0]!.id);

    // The same view again: no new announcement.
    bus.publish(inputs.knowledge(C));
    await tick();
    expect(announced).toHaveLength(2); // reason changed (knowledge_activity)
    bus.publish(inputs.knowledge(C));
    await tick();
    expect(announced).toHaveLength(2);
  });

  it('never serves a stale suggestion: expired, or older than the newest view event', async () => {
    const { bus, clock, agent } = setup();
    bus.publish(inputs.jira(C));
    await tick();
    const first = agent.suggestion(C);
    expect(agent.suggestion(C).id).toBe(first.id);

    clock.now += WORKSPACE_VIEW_SUGGESTION_TTL_MS;
    const second = agent.suggestion(C);
    expect(second.id).not.toBe(first.id);
    expect(second.createdAt).toBe(new Date(clock.now).toISOString());

    // A newer view event with the same outcome still makes the held one stale.
    const later = bus.publish(inputs.jira(C));
    const third = agent.suggestion(C);
    expect(third.id).not.toBe(second.id);
    expect(third.basedOnSequence).toBe(later.sequence);
    expect(third.view).toBe(second.view);
    // Events that do not change the view leave it alone.
    bus.publish({
      type: 'tool.started',
      payload: {
        conversationId: C,
        messageId: 'm',
        runId: null,
        toolUseId: 't',
        tool: 'x',
        summary: '',
      },
    });
    expect(agent.suggestion(C).id).toBe(third.id);
  });

  it('rebuilds a conversation from the log it did not see (restart)', () => {
    const log = new MemoryLog();
    const earlier = new EventBus({ store: log });
    earlier.publish(inputs.jira(C));
    earlier.publish(inputs.composition(C, 'running'));
    earlier.publish(inputs.jira('c-2'));
    const { agent } = setup({ log });
    expect(agent.suggestion(C)).toMatchObject({
      view: 'skill_generation',
      reason: 'composition_started',
    });
    expect(agent.suggestion('c-2')).toMatchObject({ view: 'requirement_analysis' });
    expect(agent.suggestion('c-none')).toMatchObject({
      view: 'idle',
      reason: 'no_activity',
      panels: [],
      activePanelId: null,
    });
  });

  it('re-derives on failed assertions and on a browser↔HTTP step change only', async () => {
    const runs = new FakeRuns();
    runs.setSignals('tr-1');
    const { bus, agent, announced } = setup({ runs });
    bus.publish(inputs.runCreated(C, 'tr-1'));
    bus.publish(inputs.runState(C, 'tr-1', 'running'));
    await tick();
    expect(announced.map((a) => a.event.payload)).toMatchObject([{ view: 'ui_execution' }]);

    runs.setSignals('tr-1', { lastActionKind: 'browser' });
    bus.publish(inputs.step(C, 'tr-1', 'browser', 0));
    await tick();
    const reads = runs.signalReads;
    bus.publish(inputs.step(C, 'tr-1', 'browser', 1)); // same kind: nothing to do
    await tick();
    expect(runs.signalReads).toBe(reads);

    runs.setSignals('tr-1', { lastActionKind: 'http' });
    bus.publish(inputs.step(C, 'tr-1', 'http', 2));
    await tick();
    expect(announced.at(-1)!.event.payload).toMatchObject({ view: 'api_execution' });

    runs.setSignals('tr-1', {
      lastActionKind: 'http',
      failedAssertion: { caseId: 'case-1', assertionId: 'as-1' },
    });
    bus.publish({
      type: 'run.assertion.recorded',
      sessionId: C,
      payload: { runId: 'tr-1', caseId: 'case-1', assertionId: 'as-1', status: 'failed' },
    });
    await tick();
    expect(announced.at(-1)!.event.payload).toMatchObject({
      view: 'failure',
      reason: 'assertion_failed',
    });
    expect(agent.suggestion(C).panels[0]!.target).toEqual({
      runId: 'tr-1',
      caseId: 'case-1',
      assertionId: 'as-1',
    });
  });

  it('uses the graph reader once wired, and stops after dispose', async () => {
    const graphs = new FakeGraphs().add(
      graph([task('ui', { status: 'running' }), task('api', { status: 'running' })]),
    );
    const { bus, agent, announced } = setup({ graphs });
    bus.publish(inputs.graphUpdated(C, 'running'));
    await tick();
    expect(announced.at(-1)!.event.payload).toMatchObject({
      view: 'parallel_execution',
      reason: 'graph_parallel',
    });
    agent.dispose();
    bus.publish(inputs.jira(C));
    await tick();
    expect(announced).toHaveLength(1);
  });
});
