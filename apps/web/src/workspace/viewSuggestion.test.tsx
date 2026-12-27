import {
  DEFAULT_WORKSPACE_LAYOUT,
  type WorkspaceLayout,
  type WorkspaceViewSuggestion,
} from '@studio/contracts';
import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createConversationDrafts } from '../chat/drafts';
import type { ViewSuggestionNotice } from '../connection/monitor';
import { useGraphActivity } from '../api/graphs';
import { CONV, GRAPH, viewSuggestion } from '../test/graphs';
import type { FocusSuggestion } from '../viewmodel';
import { useViewModel } from '../viewmodel/store';
import { initialViewModelState } from '../viewmodel/state';
import { suggestionKey } from './follow';
import { createWorkspaceStore } from './store';
import { suggestionFocus, type ViewNotice } from './view';
import {
  createViewSuggestionReader,
  foldViewTrigger,
  useViewTriggers,
  useWorkspaceView,
  type WorkspaceViewDeps,
} from './viewSuggestion';

const T0 = Date.parse('2026-12-20T10:00:00.000Z');

const det: FocusSuggestion = {
  kind: 'ui_step',
  panel: 'live_browser',
  target: { runId: 'run-1', stepId: 'step-1' },
  priority: 60,
  reason: 'r',
  at: '2026-12-20T10:00:00.000Z',
  sourceSequence: 9,
};

const notice = (overrides: Partial<ViewNotice> = {}): ViewNotice => ({
  conversationId: CONV,
  suggestionId: 'sugg-1',
  view: 'parallel_execution',
  basedOnSequence: 10,
  ...overrides,
});

const event = (overrides: Partial<ViewNotice> = {}): ViewSuggestionNotice => {
  const payload = notice(overrides);
  return {
    v: 1,
    id: `view-${payload.suggestionId}`,
    timestamp: '2026-12-20T10:00:00.000Z',
    sequence: payload.basedOnSequence,
    sessionId: CONV,
    runId: null,
    agentId: null,
    stepId: null,
    type: 'workspace.view.suggested',
    payload: { ...payload, source: 'rules', reason: 'graph_parallel' },
  } as ViewSuggestionNotice;
};

const serverFocus = (suggestionFocus(viewSuggestion(), notice()) as { focus: FocusSuggestion })
  .focus;

/** The newest view-changing event of the conversation seen here. */
const setLastSeq = (lastSeq: number) =>
  useViewTriggers.setState({ byConversation: { [CONV]: lastSeq } }, true);

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

beforeEach(() => {
  vi.useFakeTimers({ now: T0 });
  useViewModel.setState(initialViewModelState, true);
  useGraphActivity.setState({ byConversation: {} }, true);
  useViewTriggers.setState({ byConversation: {} }, true);
});
afterEach(() => {
  vi.useRealTimers();
  useViewModel.setState(initialViewModelState, true);
});

describe('view suggestion reader', () => {
  function reader(lastSeq: number | null = 10) {
    const reads: Array<{
      signal: AbortSignal;
      answer: ReturnType<typeof deferred<WorkspaceViewSuggestion>>;
    }> = [];
    const accepted: unknown[] = [];
    const rejected: string[] = [];
    const r = createViewSuggestionReader({
      conversationId: CONV,
      read: (_id, options) => {
        const answer = deferred<WorkspaceViewSuggestion>();
        reads.push({ signal: options.signal!, answer });
        return answer.promise;
      },
      lastSeq: () => lastSeq,
      baseKey: () => 'base',
      onAccept: (held) => accepted.push(held),
      onReject: (reason) => rejected.push(reason),
    });
    return { r, reads, accepted, rejected };
  }

  it('reads the named suggestion and accepts it while fresh', async () => {
    const { r, reads, accepted } = reader();
    r.notice(notice());
    expect(reads).toHaveLength(1);
    reads[0]!.answer.resolve(viewSuggestion());
    await vi.advanceTimersByTimeAsync(0);
    expect(accepted).toEqual([
      { focus: serverFocus, deadline: T0 + 2000, basedOnSequence: 10, baseKey: 'base' },
    ]);
  });

  it('does not even read a notice behind the events, an idle one or another conversation’s', () => {
    const { r, reads, rejected } = reader(11);
    r.notice(notice());
    r.notice(notice({ conversationId: 'other', basedOnSequence: 20 }));
    const fresh = reader(5);
    fresh.r.notice(notice({ view: 'idle' }));
    expect(reads).toHaveLength(0);
    expect(fresh.reads).toHaveLength(0);
    expect(rejected).toEqual(['stale_sequence']);
    expect(fresh.rejected).toEqual(['idle']);
  });

  it('drops the read of an older notice when a newer one comes', async () => {
    const { r, reads, accepted } = reader();
    r.notice(notice({ suggestionId: 'sugg-0' }));
    r.notice(notice());
    expect(reads[0]!.signal.aborted).toBe(true);
    reads[0]!.answer.resolve(viewSuggestion({ id: 'sugg-0' }));
    reads[1]!.answer.resolve(viewSuggestion());
    await vi.advanceTimersByTimeAsync(0);
    expect(accepted).toHaveLength(1);
  });

  it('refuses an answer that came too late, a failed read and an invalid suggestion', async () => {
    const late = reader();
    late.r.notice(notice());
    await vi.advanceTimersByTimeAsync(2500);
    late.reads[0]!.answer.resolve(viewSuggestion());
    await vi.advanceTimersByTimeAsync(0);
    expect(late.accepted).toEqual([]);
    expect(late.rejected).toEqual(['expired']);

    const failed = reader();
    failed.r.notice(notice());
    failed.reads[0]!.answer.reject(new Error('404'));
    await vi.advanceTimersByTimeAsync(0);
    expect(failed.rejected).toEqual(['read_failed']);

    const wrong = reader();
    wrong.r.notice(notice());
    wrong.reads[0]!.answer.resolve(
      viewSuggestion({
        panels: [{ id: 'x', kind: 'live_browser', pinned: false, target: { runId: 'r' } }],
        activePanelId: 'x',
      }),
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(wrong.rejected).toEqual(['panel_not_in_view']);
  });
});

describe('useWorkspaceView', () => {
  function setup(answer: WorkspaceViewSuggestion = viewSuggestion()) {
    const listeners = new Set<(notice: ViewSuggestionNotice) => void>();
    const deps: WorkspaceViewDeps = {
      subscribe: (listener) => {
        listeners.add(listener);
        return () => void listeners.delete(listener);
      },
      read: () => Promise.resolve(answer),
      now: () => Date.now(),
    };
    const store = createWorkspaceStore();
    store.getState().enterScope(CONV, { layout: DEFAULT_WORKSPACE_LAYOUT });
    const hook = renderHook(
      ({ focus }: { focus: FocusSuggestion | null }) => useWorkspaceView(store, CONV, focus, deps),
      { initialProps: { focus: det } },
    );
    const send = async (value: ViewSuggestionNotice) => {
      await act(async () => {
        listeners.forEach((listener) => listener(value));
        await vi.advanceTimersByTimeAsync(0);
      });
    };
    return { hook, store, send, listeners };
  }

  it('gives the deterministic view with its panels when no suggestion came', () => {
    setLastSeq(10);
    const { hook } = setup();
    expect(hook.result.current.source).toBe('deterministic');
    expect(hook.result.current.focus).toMatchObject({
      panel: 'live_browser',
      view: 'ui_execution',
    });
    // A run step opens no other tab (FAZ 5).
    expect(hook.result.current.focus?.companions).toBeUndefined();
  });

  it('uses a fresh suggestion and falls back to the deterministic view at its deadline', async () => {
    setLastSeq(10);
    const { hook, send } = setup();
    await send(event());
    expect(hook.result.current).toMatchObject({
      source: 'server',
      focus: { panel: 'multi_agent' },
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2001);
    });
    expect(hook.result.current).toMatchObject({
      source: 'deterministic',
      focus: { panel: 'live_browser' },
    });
  });

  it('falls back at once when a later event of the conversation arrives', async () => {
    setLastSeq(10);
    const { hook, send } = setup();
    await send(event());
    expect(hook.result.current.source).toBe('server');
    act(() => setLastSeq(11));
    expect(hook.result.current.source).toBe('deterministic');
  });

  it('keeps an applied suggestion past its deadline until the events’ own choice moves', async () => {
    setLastSeq(10);
    const { hook, send, store } = setup();
    await send(event());
    act(() => {
      store.getState().dispatchFollow({
        type: 'suggest',
        suggestion: hook.result.current.focus,
        busy: false,
        shownDone: false,
      });
    });
    expect(store.getState().follow.shown?.key).toBe(suggestionKey(serverFocus));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
    });
    expect(hook.result.current.source).toBe('server');
    hook.rerender({ focus: { ...det, target: { runId: 'run-1', stepId: 'step-2' } } });
    expect(hook.result.current).toMatchObject({
      source: 'deterministic',
      focus: { target: { stepId: 'step-2' } },
    });
  });

  it('ignores a stale notice entirely', async () => {
    setLastSeq(12);
    const { hook, send } = setup();
    await send(event());
    expect(hook.result.current.source).toBe('deterministic');
  });
});

/* ---- What a view never takes from the user ---- */

const layoutWith = (panels: WorkspaceLayout['panels'], activePanelId: string): WorkspaceLayout => ({
  ...DEFAULT_WORKSPACE_LAYOUT,
  mode: 'split',
  panels,
  activePanelId,
});

function memoryStorage() {
  const items = new Map<string, string>();
  return {
    getItem: (key: string) => items.get(key) ?? null,
    setItem: (key: string, value: string) => void items.set(key, value),
    removeItem: (key: string) => void items.delete(key),
  };
}

const browser = { id: 'live_browser-1', kind: 'live_browser' as const, target: { runId: 'run-1' } };

describe('applying a view', () => {
  it('opens the lead panel in front and the view’s others behind it', () => {
    const store = createWorkspaceStore();
    store.getState().enterScope(CONV, { layout: DEFAULT_WORKSPACE_LAYOUT });
    store
      .getState()
      .dispatchFollow({ type: 'suggest', suggestion: serverFocus, busy: false, shownDone: false });
    const { layout } = store.getState();
    expect(layout.panels.map((panel) => [panel.kind, panel.target])).toEqual([
      ['multi_agent', { graphId: GRAPH }],
      ['workflow_graph', { graphId: GRAPH }],
    ]);
    expect(layout.panels.find((panel) => panel.id === layout.activePanelId)?.kind).toBe(
      'multi_agent',
    );
    // The same view again adds nothing.
    store.getState().dispatchFollow({
      type: 'suggest',
      suggestion: { ...serverFocus, at: 'later' },
      busy: false,
      shownDone: false,
    });
    expect(store.getState().layout.panels).toHaveLength(2);
  });

  it('a draft the chat already opened is not opened again for the agent’s view (#363)', () => {
    const store = createWorkspaceStore();
    const draftTab = {
      id: 'skill_editor-1',
      kind: 'skill_editor' as const,
      pinned: false,
      target: { draftId: 'd-1', conversationId: CONV },
    };
    store.getState().enterScope(CONV, { layout: layoutWith([draftTab], draftTab.id) });
    const suggestion = viewSuggestion({
      view: 'skill_generation',
      reason: 'draft_updated',
      panels: [
        { id: 's1', kind: 'skill_editor', pinned: false, target: { draftId: 'd-1' } },
        { id: 's2', kind: 'workflow_graph', pinned: false, target: { draftId: 'd-1' } },
      ],
      activePanelId: 's1',
    });
    const checked = suggestionFocus(
      suggestion,
      notice({ view: 'skill_generation', suggestionId: suggestion.id }),
    );
    expect(checked.ok).toBe(true);
    const focus = (checked as { focus: FocusSuggestion }).focus;
    // A skill's workflow is not drawn: that tab is left out of the view.
    expect(focus.companions).toBeUndefined();
    store
      .getState()
      .dispatchFollow({ type: 'suggest', suggestion: focus, busy: false, shownDone: false });
    expect(store.getState().layout.panels).toEqual([draftTab]);
  });

  it('points a one-tab companion at the new run instead of adding another', () => {
    const store = createWorkspaceStore();
    store.getState().enterScope(CONV, {
      layout: layoutWith(
        [
          { ...browser, pinned: false },
          {
            id: 'execution_timeline-1',
            kind: 'execution_timeline',
            pinned: false,
            target: { runId: 'run-0' },
          },
        ],
        'live_browser-1',
      ),
    });
    store.getState().dispatchFollow({
      type: 'suggest',
      suggestion: {
        ...det,
        target: { runId: 'run-2', stepId: 's' },
        view: 'ui_execution',
        companions: [{ panel: 'execution_timeline', target: { runId: 'run-2' } }],
      },
      busy: false,
      shownDone: false,
    });
    const { panels } = store.getState().layout;
    expect(panels).toHaveLength(2);
    expect(panels.find((panel) => panel.kind === 'execution_timeline')?.target).toEqual({
      runId: 'run-2',
    });
  });

  it('keeps a pinned panel: the view waits and nothing is added', () => {
    const store = createWorkspaceStore();
    store.getState().enterScope(CONV, {
      layout: layoutWith([{ ...browser, pinned: true }], 'live_browser-1'),
    });
    expect(store.getState().follow.mode).toBe('pinned');
    const before = store.getState().layout;
    store
      .getState()
      .dispatchFollow({ type: 'suggest', suggestion: serverFocus, busy: false, shownDone: false });
    expect(store.getState().layout).toBe(before);
    expect(store.getState().follow).toMatchObject({ pending: serverFocus, pendingReason: 'mode' });
  });

  it('keeps a manual choice', () => {
    const store = createWorkspaceStore();
    store.getState().enterScope(CONV, {
      layout: layoutWith(
        [
          { ...browser, pinned: false },
          { id: 'run_summary-1', kind: 'run_summary', pinned: false, target: { runId: 'run-1' } },
        ],
        'live_browser-1',
      ),
    });
    store.getState().setActivePanel('run_summary-1');
    expect(store.getState().follow.mode).toBe('manual');
    const before = store.getState().layout;
    store
      .getState()
      .dispatchFollow({ type: 'suggest', suggestion: serverFocus, busy: false, shownDone: false });
    expect(store.getState().layout).toBe(before);
    expect(store.getState().follow.pendingReason).toBe('mode');
  });

  it('waits while the user types (the composer too), scrolls or has focus; a stale wait gives way', () => {
    const store = createWorkspaceStore();
    store.getState().enterScope(CONV, {
      layout: layoutWith([{ ...browser, pinned: false }], 'live_browser-1'),
    });
    const drafts = createConversationDrafts({
      api: { getDraft: vi.fn(), putDraft: vi.fn() } as never,
      storage: memoryStorage(),
      isOnline: () => false,
    });
    const composer = drafts.get(CONV);
    composer.set('Favoriler modülünü');
    const before = store.getState().layout;
    store
      .getState()
      .dispatchFollow({ type: 'suggest', suggestion: serverFocus, busy: true, shownDone: false });
    expect(store.getState().layout).toBe(before);
    expect(store.getState().follow).toMatchObject({ pending: serverFocus, pendingReason: 'busy' });
    // Two seconds later the suggestion is stale: the deterministic view takes its place in the wait.
    const deterministic = { ...det, view: 'ui_execution' as const };
    store
      .getState()
      .dispatchFollow({ type: 'suggest', suggestion: deterministic, busy: true, shownDone: false });
    expect(store.getState().follow.pending).toBe(deterministic);
    expect(store.getState().layout).toBe(before);
    // What the user is writing is never touched by a view.
    expect(composer.value).toBe('Favoriler modülünü');
    drafts.forget(CONV);
  });
});

describe('view-changing events (#363)', () => {
  const event = (type: string, sequence: number, payload: Record<string, unknown> = {}) =>
    ({ type, sequence, sessionId: CONV, payload }) as unknown as Parameters<
      typeof foldViewTrigger
    >[1];
  const empty = { byConversation: {} };

  it('counts graph, run, draft and review events, by the conversation they name', () => {
    let state = foldViewTrigger(empty, event('graph.updated', 5, { conversationId: 'c-2' }));
    state = foldViewTrigger(state, event('run.state', 7));
    expect(state.byConversation).toEqual({ 'c-2': 5, [CONV]: 7 });
    // An older event changes nothing.
    expect(foldViewTrigger(state, event('review.updated', 6))).toBe(state);
  });

  it('a tool, message or frame event never makes a suggestion stale', () => {
    for (const type of [
      'tool.started',
      'tool.completed',
      'message.delta',
      'run.frame',
      'run.step.updated',
    ])
      expect(foldViewTrigger(empty, event(type, 9))).toBe(empty);
  });
});
