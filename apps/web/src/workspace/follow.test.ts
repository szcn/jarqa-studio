import { describe, expect, it } from 'vitest';
import type { FocusSuggestion } from '../viewmodel';
import {
  createInteractionTracker,
  followReduce,
  initialFollow,
  INTERACTION_IDLE_MS,
  panelSubject,
  pillSuggestion,
  suggestionKey,
  waitingQuestion,
  type FollowAction,
  type FollowState,
} from './follow';
import { isQuiet, shownIsDone } from './followController';

function suggest(
  kind: FocusSuggestion['kind'],
  panel: FocusSuggestion['panel'],
  target: FocusSuggestion['target'],
  priority: number,
  sourceSequence: number | null = 1,
): FocusSuggestion {
  return {
    kind,
    panel,
    target,
    priority,
    reason: `neden:${kind}`,
    at: '2026-12-19T10:00:00.000Z',
    sourceSequence,
  };
}

const ui = suggest('ui_step', 'live_browser', { runId: 'r1', stepId: 's1' }, 60);
const api = suggest('api_step', 'api_inspector', { runId: 'r1', stepId: 's2' }, 60);
const question = suggest('question', 'user_input_request', { questionId: 'q1' }, 100);
const summary = suggest('run_summary', 'run_summary', { runId: 'r1' }, 30);

const idle = { busy: false, shownDone: false };
/** Runs actions in order; returns the final state and every suggestion that was opened. */
function run(actions: FollowAction[], from: FollowState = initialFollow()) {
  const opened: FocusSuggestion[] = [];
  let state = from;
  for (const action of actions) {
    const result = followReduce(state, action);
    state = result.state;
    if (result.open) opened.push(result.open);
  }
  return { state, opened };
}

describe('follow modes', () => {
  it('auto: the suggestion comes to the front, and the same one is not opened twice', () => {
    const { state, opened } = run([
      { type: 'suggest', suggestion: ui, ...idle },
      { type: 'suggest', suggestion: { ...ui }, ...idle },
      { type: 'suggest', suggestion: api, ...idle },
    ]);
    expect(opened).toEqual([ui, api]);
    expect(state.shown).toEqual({ key: suggestionKey(api), priority: 60, reason: api.reason });
    expect(state.pending).toBeNull();
  });

  it('auto: a lower priority waits while the work on screen goes on, and comes when it is over', () => {
    const shown = run([{ type: 'suggest', suggestion: question, ...idle }]).state;
    const waiting = run([{ type: 'suggest', suggestion: api, ...idle }], shown);
    expect(waiting.opened).toEqual([]);
    expect(waiting.state.pendingReason).toBe('priority');
    expect(pillSuggestion(waiting.state)).toBe(api);

    const over = run([{ type: 'suggest', suggestion: api, busy: false, shownDone: true }], shown);
    expect(over.opened).toEqual([api]);
    // Equal or higher always may.
    expect(run([{ type: 'suggest', suggestion: question, ...idle }], over.state).opened).toEqual([
      question,
    ]);
  });

  it('the view model suggests the most important thing going on: lower means the shown is over', () => {
    expect(shownIsDone({ priority: 100 }, api)).toBe(true);
    expect(shownIsDone({ priority: 60 }, api)).toBe(false);
    expect(shownIsDone(null, api)).toBe(false);
    expect(shownIsDone({ priority: 60 }, null)).toBe(false);
  });

  it('auto → manual → pinned → auto', () => {
    let { state, opened } = run([{ type: 'suggest', suggestion: ui, ...idle }]);
    expect(state.mode).toBe('auto');
    expect(opened).toEqual([ui]);

    // The user picks a tab: following stops, and what happens next only waits.
    ({ state, opened } = run(
      [{ type: 'select' }, { type: 'suggest', suggestion: api, ...idle }],
      state,
    ));
    expect(state.mode).toBe('manual');
    expect(opened).toEqual([]);
    expect(state.pendingReason).toBe('mode');
    expect(pillSuggestion(state)).toBe(api);

    // Pinned: not even a question replaces the panel; it is offered as a call beside it.
    ({ state, opened } = run(
      [{ type: 'pin' }, { type: 'suggest', suggestion: question, ...idle }],
      state,
    ));
    expect(state.mode).toBe('pinned');
    expect(opened).toEqual([]);
    expect(waitingQuestion(state)).toBe(question);
    expect(run([{ type: 'show' }], state).opened).toEqual([]);
    expect(run([{ type: 'idle', shownDone: true }], state).opened).toEqual([]);

    // Back to auto: the current suggestion comes at once.
    ({ state, opened } = run(
      [{ type: 'suggest', suggestion: api, ...idle }, { type: 'auto' }],
      state,
    ));
    expect(state.mode).toBe('auto');
    expect(opened).toEqual([api]);
    expect(state.pending).toBeNull();
    expect(state.shown?.key).toBe(suggestionKey(api));
  });

  it('unpin leaves the choice with the user (manual); returning to auto ignores busy hands', () => {
    const pinned = run([{ type: 'pin' }, { type: 'suggest', suggestion: ui, ...idle }]).state;
    expect(followReduce(pinned, { type: 'unpin' }).state.mode).toBe('manual');
    expect(followReduce(initialFollow('manual'), { type: 'unpin' }).state.mode).toBe('manual');
    expect(followReduce(pinned, { type: 'auto' }).open).toBe(ui);
    // Nothing to show: the mode still changes.
    expect(followReduce(initialFollow('manual'), { type: 'auto' })).toEqual({
      state: initialFollow('auto'),
      open: null,
    });
  });

  it('manual: the pill shows the waiting suggestion on request and the mode stays', () => {
    const { state, opened } = run([
      { type: 'select' },
      { type: 'suggest', suggestion: api, ...idle },
      { type: 'show' },
    ]);
    expect(opened).toEqual([api]);
    expect(state.mode).toBe('manual');
    expect(pillSuggestion(state)).toBeNull();
  });

  it('no suggestion: the panel stays, and whatever comes next may take it', () => {
    const { state, opened } = run([
      { type: 'suggest', suggestion: question, ...idle },
      { type: 'suggest', suggestion: null, ...idle },
      { type: 'suggest', suggestion: summary, ...idle },
    ]);
    expect(opened).toEqual([question, summary]);
    expect(state.shown?.priority).toBe(30);
  });
});

describe('a panel the user closed', () => {
  const draft = suggest('skill_draft', 'skill_editor', { draftId: 'd1' }, 50);
  const plan = suggest('plan', 'test_plan', { draftId: 'd2' }, 40);
  const subject = panelSubject('skill_editor', { draftId: 'd1' });

  it('stays closed: the same subject waits behind the pill, another one still comes', () => {
    const { state, opened } = run([
      { type: 'suggest', suggestion: draft, ...idle },
      { type: 'closed', subject },
      // The next turn: nothing to suggest, then the same draft is updated.
      { type: 'suggest', suggestion: null, ...idle },
      { type: 'suggest', suggestion: draft, ...idle },
    ]);
    expect(opened).toEqual([draft]);
    expect(state).toMatchObject({ mode: 'auto', pendingReason: 'closed', closed: [subject] });
    expect(pillSuggestion(state)).toBe(draft);
    // Hands going still do not bring it back either.
    expect(followReduce(state, { type: 'idle', shownDone: false }).open).toBeNull();
    // Another draft is news of its own.
    expect(followReduce(state, { type: 'suggest', suggestion: plan, ...idle }).open).toBe(plan);
  });

  it('is the subject, not the step: a closed live browser is not reopened by the next step', () => {
    const next = suggest('ui_step', 'live_browser', { runId: 'r1', stepId: 's9' }, 60);
    const { state, opened } = run([
      { type: 'suggest', suggestion: ui, ...idle },
      { type: 'closed', subject: panelSubject('live_browser', { runId: 'r1' }) },
      { type: 'suggest', suggestion: next, ...idle },
    ]);
    expect(opened).toEqual([ui]);
    expect(state.pending).toBe(next);
    // A question of the same run is another panel and takes the screen.
    expect(followReduce(state, { type: 'suggest', suggestion: question, ...idle }).open).toBe(
      question,
    );
  });

  it('comes back when the user asks: the pill, or a return to automatic', () => {
    const closed = run([
      { type: 'suggest', suggestion: draft, ...idle },
      { type: 'closed', subject },
      { type: 'suggest', suggestion: null, ...idle },
      { type: 'suggest', suggestion: draft, ...idle },
    ]).state;
    const shown = followReduce(closed, { type: 'show' });
    expect(shown.open).toBe(draft);
    expect(shown.state.closed).toEqual([]);
    const auto = followReduce(closed, { type: 'auto' });
    expect(auto.open).toBe(draft);
    expect(auto.state.closed).toEqual([]);
  });

  it('means nothing outside automatic: there the mode already holds everything', () => {
    const manual = run([{ type: 'suggest', suggestion: draft, ...idle }, { type: 'select' }]).state;
    expect(followReduce(manual, { type: 'closed', subject }).state).toBe(manual);
  });
});

describe('deferral', () => {
  it('waits while the user is busy and applies when the hands are still', () => {
    const shown = run([{ type: 'suggest', suggestion: ui, ...idle }]).state;
    const busy = followReduce(shown, {
      type: 'suggest',
      suggestion: api,
      busy: true,
      shownDone: false,
    });
    expect(busy.open).toBeNull();
    expect(busy.state.pendingReason).toBe('busy');
    expect(pillSuggestion(busy.state)).toBe(api);
    // The panel on screen is still the one the user was working in.
    expect(busy.state.shown?.key).toBe(suggestionKey(ui));

    const still = followReduce(busy.state, { type: 'idle', shownDone: false });
    expect(still.open).toBe(api);
    expect(still.state.pending).toBeNull();
  });

  it('the newest suggestion replaces an older waiting one; the pill can be pressed at any time', () => {
    const { state } = run([
      { type: 'suggest', suggestion: ui, ...idle },
      { type: 'suggest', suggestion: api, busy: true, shownDone: false },
      { type: 'suggest', suggestion: question, busy: true, shownDone: false },
    ]);
    expect(state.pending).toBe(question);
    expect(waitingQuestion(state)).toBe(question);
    expect(followReduce(state, { type: 'show' }).open).toBe(question);
  });

  it('idle moves only what waited for the hands: not a mode, a priority or a quiet suggestion', () => {
    const manual = run([{ type: 'select' }, { type: 'suggest', suggestion: api, ...idle }]).state;
    expect(followReduce(manual, { type: 'idle', shownDone: true }).open).toBeNull();

    const lower = run([
      { type: 'suggest', suggestion: question, ...idle },
      { type: 'suggest', suggestion: api, ...idle },
    ]).state;
    expect(followReduce(lower, { type: 'idle', shownDone: false }).open).toBeNull();

    const draft = suggest('skill_draft', 'skill_editor', { draftId: 'd1' }, 50, null);
    expect(isQuiet(draft)).toBe(true);
    expect(isQuiet(ui)).toBe(false);
    // Read back, an active step is still something to show.
    expect(isQuiet({ ...ui, sourceSequence: null })).toBe(false);
    const quiet = followReduce(initialFollow(), {
      type: 'suggest',
      suggestion: draft,
      ...idle,
      quiet: true,
    });
    expect(quiet.open).toBeNull();
    expect(quiet.state.pendingReason).toBe('quiet');
    expect(followReduce(quiet.state, { type: 'idle', shownDone: false }).open).toBeNull();
    expect(followReduce(quiet.state, { type: 'show' }).open).toBe(draft);
  });

  it('tracks typing, scrolling and focus, each with its own end', () => {
    let now = 1000;
    const tracker = createInteractionTracker(() => now);
    expect(tracker.busy()).toBeNull();
    expect(tracker.idleIn()).toBeNull();

    tracker.typed();
    now += 200;
    expect(tracker.busy()).toBe('typing');
    expect(tracker.idleIn()).toBe(INTERACTION_IDLE_MS - 200);
    now += INTERACTION_IDLE_MS;
    expect(tracker.busy()).toBeNull();
    // Sending ends the typing at once.
    tracker.typed();
    tracker.submitted();
    expect(tracker.busy()).toBeNull();

    tracker.scrolled();
    expect(tracker.busy()).toBe('scrolling');
    now += INTERACTION_IDLE_MS;
    expect(tracker.busy()).toBeNull();

    // Focus in the panel holds for as long as it stays there; no timer ends it.
    tracker.setFocusInside(true);
    now += 60_000;
    expect(tracker.busy()).toBe('focus');
    expect(tracker.idleIn()).toBeNull();
    tracker.setFocusInside(false);
    expect(tracker.busy()).toBeNull();
  });

  it('asks the probe where the focus is: a focus that left without a focusout holds nothing', () => {
    let focused = true;
    const tracker = createInteractionTracker(
      () => 0,
      INTERACTION_IDLE_MS,
      () => focused,
    );
    tracker.setFocusInside(true);
    expect(tracker.busy()).toBe('focus');
    // The focused button was removed (an answered question): no focus event said so.
    focused = false;
    expect(tracker.busy()).toBeNull();
  });
});

describe('suggestion identity', () => {
  it('is the panel kind and its target, whatever the key order', () => {
    expect(suggestionKey({ panel: 'live_browser', target: { runId: 'r', stepId: 's' } })).toBe(
      suggestionKey({ panel: 'live_browser', target: { stepId: 's', runId: 'r' } }),
    );
    expect(suggestionKey(ui)).not.toBe(suggestionKey(api));
    expect(suggestionKey(ui)).not.toBe(
      suggestionKey({ panel: 'live_browser', target: { runId: 'r1', stepId: 's9' } }),
    );
  });
});
