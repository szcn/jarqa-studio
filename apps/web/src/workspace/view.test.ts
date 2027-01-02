import { WORKSPACE_VIEW_PANELS, WorkspaceViewKind } from '@studio/contracts';
import { describe, expect, it } from 'vitest';
import type { GraphActivity } from '../api/graphs';
import { CONV, GRAPH, viewSuggestion } from '../test/graphs';
import type { FocusSuggestion } from '../viewmodel';
import { suggestionKey } from './follow';
import {
  behindEvents,
  chooseView,
  deterministicView,
  graphViewCandidate,
  questionsPinnedInChat,
  suggestionDeadline,
  suggestionFocus,
  VIEW_PRIORITY,
  withView,
  type HeldSuggestion,
  type ViewNotice,
} from './view';

const AT = '2026-12-20T10:00:00.000Z';

const focus = (overrides: Partial<FocusSuggestion>): FocusSuggestion => ({
  kind: 'ui_step',
  panel: 'live_browser',
  target: { runId: 'run-1', stepId: 'step-1' },
  priority: 60,
  reason: 'r',
  at: AT,
  sourceSequence: 5,
  ...overrides,
});

describe('questionsPinnedInChat (K-451)', () => {
  it('is true only for the conversation whose questions stand above its composer', () => {
    // The chat page shows c1 with a composer: its questions are answered there.
    expect(questionsPinnedInChat('c1', 'c1')).toBe(true);
    // No composer (somebody else's conversation) or another page: nothing is pinned.
    expect(questionsPinnedInChat(null, 'c1')).toBe(false);
    // The workspace follows another conversation than the one whose questions are pinned.
    expect(questionsPinnedInChat('c2', 'c1')).toBe(false);
    expect(questionsPinnedInChat(null, null)).toBe(false);
  });
});

const parallel = (overrides: Partial<GraphActivity> = {}): GraphActivity => ({
  graphId: GRAPH,
  status: 'running',
  running: 2,
  peakRunning: 2,
  revision: 3,
  seq: 9,
  at: AT,
  ...overrides,
});

const notice = (overrides: Partial<ViewNotice> = {}): ViewNotice => ({
  conversationId: CONV,
  suggestionId: 'sugg-1',
  view: 'parallel_execution',
  basedOnSequence: 10,
  ...overrides,
});

describe('deterministic view', () => {
  it('names the view of a run step but opens no other tab (FAZ 5: one panel per step)', () => {
    const ui = withView(focus({}), null);
    expect(ui.view).toBe('ui_execution');
    expect(ui.companions).toBeUndefined();

    const failure = withView(
      focus({
        kind: 'failed_assertion',
        panel: 'failure_analysis',
        target: { runId: 'run-1', caseId: 'c-1', assertionId: 'a-1', evidenceId: 'ev-1' },
        priority: 80,
      }),
      null,
    );
    expect(failure.view).toBe('failure');
    expect(failure.companions).toBeUndefined();
  });

  it('draws a skill’s workflow only once a graph exists; a finished run opens no report by itself', () => {
    const draft = focus({
      kind: 'skill_draft',
      panel: 'skill_editor',
      target: { draftId: 'd-1', conversationId: CONV },
      priority: 50,
    });
    expect(withView(draft, null).companions).toBeUndefined();
    const drawn = withView(draft, parallel());
    expect(drawn.companions).toEqual([{ panel: 'workflow_graph', target: { graphId: GRAPH } }]);
    // Every companion is one of its view's panels (`WORKSPACE_VIEW_PANELS`).
    for (const companion of drawn.companions ?? [])
      expect(WORKSPACE_VIEW_PANELS[drawn.view!]).toContain(companion.panel);
    const summary = withView(
      focus({ kind: 'run_summary', panel: 'run_summary', target: { runId: 'r' }, priority: 30 }),
      null,
    );
    expect(summary.view).toBe('completed');
    // FAZ 5: at the run's end its summary is in front and no report tab opens by itself.
    expect(summary.panel).toBe('run_summary');
    expect(summary.companions).toBeUndefined();
    // A draft kind without a view is left as it is.
    const plan = focus({
      kind: 'plan',
      panel: 'test_plan',
      target: { draftId: 'p' },
      priority: 40,
    });
    expect(withView(plan, null)).toBe(plan);
  });

  it('brings the multi-agent view while a graph runs tasks in parallel, and keeps it until it ends', () => {
    expect(graphViewCandidate(null)).toBeNull();
    expect(graphViewCandidate(parallel({ peakRunning: 1, running: 1 }))).toBeNull();
    const candidate = graphViewCandidate(parallel())!;
    expect(candidate).toMatchObject({
      kind: 'view',
      view: 'parallel_execution',
      panel: 'multi_agent',
      target: { graphId: GRAPH },
      companions: [{ panel: 'workflow_graph', target: { graphId: GRAPH } }],
      sourceSequence: 9,
    });
    // One task running for a moment: still the same view (no flapping).
    expect(graphViewCandidate(parallel({ running: 1 }))).not.toBeNull();
    expect(graphViewCandidate(parallel({ status: 'completed', running: 0 }))).toBeNull();
  });

  it('puts a question and a failure before the multi-agent view, a single step after it', () => {
    const graph = parallel();
    expect(deterministicView(focus({}), graph)?.panel).toBe('multi_agent');
    const question = focus({
      kind: 'question',
      panel: 'user_input_request',
      target: { questionId: 'q-1' },
      priority: 100,
    });
    expect(deterministicView(question, graph)).toBe(question);
    const failure = focus({ kind: 'failed_assertion', panel: 'failure_analysis', priority: 80 });
    expect(deterministicView(failure, graph)?.panel).toBe('failure_analysis');
    expect(deterministicView(null, graph)?.panel).toBe('multi_agent');
    expect(deterministicView(null, null)).toBeNull();
  });

  it('gives every view a priority', () => {
    expect(Object.keys(VIEW_PRIORITY).sort()).toEqual([...WorkspaceViewKind.options].sort());
  });
});

describe('server suggestion', () => {
  it('becomes the view’s lead panel with the others behind it', () => {
    const checked = suggestionFocus(viewSuggestion({ activePanelId: 'p2' }), notice());
    expect(checked).toMatchObject({
      ok: true,
      focus: {
        kind: 'view',
        view: 'parallel_execution',
        panel: 'workflow_graph',
        target: { graphId: GRAPH },
        companions: [{ panel: 'multi_agent', target: { graphId: GRAPH } }],
        priority: VIEW_PRIORITY.parallel_execution,
        sourceSequence: 10,
      },
    });
  });

  it('is refused whole when it is not the notice’s, or names a panel its view does not have', () => {
    const reason = (s: Parameters<typeof suggestionFocus>[0], n = notice()) => {
      const checked = suggestionFocus(s, n);
      return checked.ok ? null : checked.reason;
    };
    expect(reason(viewSuggestion({ id: 'sugg-2' }))).toBe('superseded');
    expect(reason(viewSuggestion({ conversationId: 'other' }))).toBe('conversation');
    expect(reason(viewSuggestion(), notice({ view: 'failure' }))).toBe('view_mismatch');
    // A run's own views (FAZ 5) stay with the event-driven view model, whatever the server says.
    for (const view of ['ui_execution', 'api_execution', 'failure', 'completed'] as const)
      expect(
        reason(
          viewSuggestion({
            view,
            panels: [{ id: 'p1', kind: 'run_summary', pinned: false, target: { runId: 'r' } }],
            activePanelId: 'p1',
          }),
          notice({ view }),
        ),
      ).toBe('run_view');
    expect(
      reason(
        viewSuggestion({ view: 'idle', panels: [], activePanelId: null }),
        notice({ view: 'idle' }),
      ),
    ).toBe('idle');
    expect(
      reason(
        viewSuggestion({
          panels: [{ id: 'x', kind: 'live_browser', pinned: false, target: { runId: 'r' } }],
          activePanelId: 'x',
        }),
      ),
    ).toBe('panel_not_in_view');
    expect(
      reason(
        viewSuggestion({
          panels: [{ id: 'x', kind: 'multi_agent', pinned: false, target: {} }],
          activePanelId: 'x',
        }),
      ),
    ).toBe('panel_invalid');
    expect(reason(viewSuggestion({ panels: [], activePanelId: null }))).toBe('empty');
  });

  it('never takes over the server’s pin', () => {
    const pinned = viewSuggestion({
      panels: [{ id: 'p1', kind: 'multi_agent', pinned: true, target: { graphId: GRAPH } }],
    });
    const checked = suggestionFocus(pinned, notice());
    expect(checked.ok && 'pinned' in checked.focus).toBe(false);
  });

  it('measures its life on this browser’s clock from the notice, capped at the TTL', () => {
    const received = 1_000_000;
    expect(suggestionDeadline(viewSuggestion(), received)).toBe(received + 2000);
    // A server clock far ahead or behind does not matter: only the life counts.
    const skewed = viewSuggestion({
      createdAt: '2030-01-01T00:00:00.000Z',
      expiresAt: '2030-01-01T00:00:01.500Z',
    });
    expect(suggestionDeadline(skewed, received)).toBe(received + 1500);
    const long = viewSuggestion({ expiresAt: '2026-12-20T11:00:00.000Z' });
    expect(suggestionDeadline(long, received)).toBe(received + 2000);
    const backwards = viewSuggestion({ expiresAt: '2026-12-20T09:00:00.000Z' });
    expect(suggestionDeadline(backwards, received)).toBe(received);
  });

  it('is behind the events once a later event of the conversation was seen', () => {
    expect(behindEvents(10, null)).toBe(false);
    expect(behindEvents(10, 10)).toBe(false);
    expect(behindEvents(10, 11)).toBe(true);
  });
});

describe('chooseView', () => {
  const det = focus({});
  const server = (suggestionFocus(viewSuggestion(), notice()) as { focus: FocusSuggestion }).focus;
  const held = (overrides: Partial<HeldSuggestion> = {}): HeldSuggestion => ({
    focus: server,
    deadline: 2000,
    basedOnSequence: 10,
    baseKey: suggestionKey(det),
    ...overrides,
  });
  const base = { deterministic: det, now: 1000, lastSeq: 10, shownKey: null };

  it('uses a fresh server suggestion, the deterministic view otherwise', () => {
    expect(chooseView({ ...base, held: null })).toEqual({
      focus: det,
      source: 'deterministic',
      release: false,
    });
    expect(chooseView({ ...base, held: held() })).toMatchObject({
      focus: server,
      source: 'server',
    });
    // Expired before it was applied (the user's hands held it): deterministic, and let go.
    expect(chooseView({ ...base, now: 2000, held: held() })).toEqual({
      focus: det,
      source: 'deterministic',
      release: true,
    });
    // Behind the events: deterministic.
    expect(chooseView({ ...base, lastSeq: 11, held: held() })).toMatchObject({
      source: 'deterministic',
      release: true,
    });
  });

  it('never puts a suggestion before an open question', () => {
    const question = focus({ kind: 'question', panel: 'user_input_request', priority: 100 });
    expect(chooseView({ ...base, deterministic: question, held: held() })).toMatchObject({
      focus: question,
      release: false,
    });
  });

  it('keeps an applied suggestion after its deadline until the events move on', () => {
    const shownKey = suggestionKey(server);
    expect(chooseView({ ...base, now: 99_999, lastSeq: 50, shownKey, held: held() })).toMatchObject(
      {
        focus: server,
        source: 'server',
      },
    );
    const moved = focus({ target: { runId: 'run-1', stepId: 'step-2' } });
    expect(
      chooseView({ ...base, deterministic: moved, now: 99_999, shownKey, held: held() }),
    ).toEqual({ focus: moved, source: 'deterministic', release: true });
  });
});
