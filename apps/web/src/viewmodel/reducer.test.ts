import type { ExecutionEvent, ExecutionEventInput } from '@studio/contracts';
import { describe, expect, it } from 'vitest';
import {
  agentQuestion,
  agentRun,
  conversationWorkspace,
  planDraft,
  skillDraft,
} from '../test/definitions';
import { assertion, httpStep, runStep, testCase, testRun } from '../test/runs';
import { replay, runScript, shuffled, viewEvent, viewEvents } from '../test/viewmodel';
import { boundedRaw, RAW_EVENT_MAX, selectActivity } from './activity';
import { selectActiveAgents, selectFocus } from './focus';
import { reduceViewModel } from './reducer';
import {
  ACTIVITY_LIMIT,
  initialViewModelState,
  testRunOf,
  LIMITS,
  syncNeeded,
  type ViewModelState,
} from './state';

const C1 = { sessionId: 'c1' } as const;
const scope = (runId?: string) => ({ conversationId: 'c1', runId });

/** A conversation with everything in it: a draft, a plan, a question, two runs, a handoff. */
function story(): ExecutionEvent[] {
  const draft = (
    draftId: string,
    kind: 'skill' | 'plan',
    iteration: number,
  ): ExecutionEventInput => ({
    type: 'workspace.draft.updated',
    ...C1,
    payload: { draftId, conversationId: 'c1', kind, iteration, status: 'draft' },
  });
  return viewEvents(10, [
    {
      type: 'message.created',
      ...C1,
      payload: { conversationId: 'c1', messageId: 'u1', role: 'user' },
    },
    {
      type: 'message.started',
      ...C1,
      payload: {
        conversationId: 'c1',
        messageId: 'a1',
        replyTo: 'u1',
        providerKind: 'claude-local',
      },
    },
    draft('d-skill', 'skill', 1),
    draft('d-skill', 'skill', 2),
    draft('d-plan', 'plan', 1),
    ...runScript({ runId: 'run-1', steps: 5, failAt: 3, finish: true }).slice(0, -3),
    {
      type: 'question.asked',
      ...C1,
      runId: 'agent-run-1',
      agentId: 'ornek-ui-ajani',
      payload: { questionId: 'q1', conversationId: 'c1', messageId: 'a1', testRunId: 'run-1' },
    },
    {
      type: 'question.answered',
      ...C1,
      payload: { questionId: 'q1', conversationId: 'c1', status: 'answered', testRunId: 'run-1' },
    },
    ...runScript({ runId: 'run-1', steps: 5, failAt: 3, finish: true }).slice(-3),
    ...runScript({ runId: 'run-2', steps: 3, finish: true }),
    {
      type: 'conversation.handoff',
      ...C1,
      payload: { conversationId: 'c1', fromAgentId: null, toAgentId: 'ornek-ajan', reason: null },
    },
    { type: 'skill.changed', payload: { name: 'ornek-skill', revision: 2 } },
  ]);
}

describe('reduceViewModel: replay', () => {
  it('gives the same state when the same events are replayed', () => {
    const events = story();
    expect(events.length).toBeGreaterThan(50);
    const first = replay(events);
    const second = replay(events);
    expect(second).toEqual(first);
    expect(second).not.toBe(first);
    // One at a time or all at once makes no difference either.
    let stepwise: ViewModelState = initialViewModelState;
    for (const event of events) stepwise = reduceViewModel(stepwise, { type: 'event', event });
    expect(stepwise).toEqual(first);
    expect(syncNeeded(first)).toBe(false);
  });

  it('takes its times from the events, never from the clock', () => {
    const events = story();
    const before = replay(events);
    const realNow = Date.now;
    try {
      Date.now = () => 0;
      expect(replay(events)).toEqual(before);
    } finally {
      Date.now = realNow;
    }
    const focus = selectFocus(before, scope('run-2'));
    expect(focus?.at).toBe(events.find((e) => e.sequence === focus?.sourceSequence)?.timestamp);
  });

  it('does not change the state it was given', () => {
    const events = story();
    const half = replay(events.slice(0, 30));
    const copy = structuredClone(half);
    replay(events.slice(30), half);
    expect(half).toEqual(copy);
  });

  it('drops a repeated event: the same state object comes back', () => {
    const events = story();
    const state = replay(events);
    for (const event of events) {
      expect(reduceViewModel(state, { type: 'event', event })).toBe(state);
    }
  });

  it('ends in the same state whatever order the events arrive in, repeats included', () => {
    const events = story();
    const ordered = replay(events);
    for (const seed of [1, 2, 3, 4, 5, 6, 7, 8]) {
      const mixed = shuffled([...events, ...events.slice(5, 40)], seed);
      expect(replay(mixed), `seed ${seed}`).toEqual(ordered);
    }
    expect(replay([...events].reverse())).toEqual(ordered);
  });

  it('puts a late event where its sequence says', () => {
    const events = story();
    const late = events[20]!;
    const state = replay([...events.filter((event) => event !== late), late]);
    const lines = state.activity['c:c1']!;
    expect(lines.map((line) => line.sequence)).toEqual(
      [...lines.map((line) => line.sequence)].sort((a, b) => a - b),
    );
    expect(state).toEqual(replay(events));
  });

  it('ignores a live frame and an event without a usable sequence', () => {
    const state = replay(story());
    const frame = viewEvent(999, {
      type: 'run.frame',
      ...C1,
      payload: {
        runId: 'run-1',
        sequence: 4,
        capturedAt: '2026-12-19T10:00:00.000Z',
        url: 'http://127.0.0.1:8895/',
        title: 'Giriş',
        sensitive: false,
      },
    });
    expect(reduceViewModel(state, { type: 'event', event: frame })).toBe(state);
    const broken = { ...story()[0]!, id: 'x', sequence: Number.NaN };
    expect(reduceViewModel(state, { type: 'event', event: broken })).toBe(state);
  });
});

describe('reduceViewModel: holes and sync', () => {
  const events = story();

  it('flags a hole, and clears it when the missing events arrive late', () => {
    const missing = events.slice(12, 15);
    const rest = events.filter((event) => !missing.includes(event));
    let state = replay(rest);
    expect(syncNeeded(state)).toBe(true);
    expect(state.holes).toEqual([
      { from: missing[0]!.sequence, to: missing[2]!.sequence, at: events[15]!.timestamp },
    ]);
    state = replay([missing[1]!], state);
    expect(state.holes.map((hole) => [hole.from, hole.to])).toEqual([
      [missing[0]!.sequence, missing[0]!.sequence],
      [missing[2]!.sequence, missing[2]!.sequence],
    ]);
    state = replay([missing[2]!, missing[0]!], state);
    expect(syncNeeded(state)).toBe(false);
    expect(state).toEqual(replay(events));
  });

  it('settles a hole once REST was read again, and marks the place in the activity', () => {
    const lost = events.slice(12, 15);
    let state = replay(events.filter((event) => !lost.includes(event)));
    const upTo = state.maxSequence;
    state = reduceViewModel(state, { type: 'synced', upTo });
    expect(syncNeeded(state)).toBe(false);
    expect(state.gapMarks).toEqual([{ after: lost[0]!.sequence - 1, at: events[15]!.timestamp }]);
    const lines = selectActivity(state, scope(), 500);
    const gap = lines.findIndex((line) => line.id.startsWith('gap:'));
    expect(gap).toBeGreaterThan(0);
    expect(lines[gap]!.text).toBe(
      'Bağlantı kesildi; bu aradaki bazı işlemler listede olmayabilir.',
    );
    expect(lines[gap]!.tone).toBe('warning');
    // What was lost is settled: arriving after all, it is a repeat.
    expect(replay(lost, state)).toBe(state);
    // Settling twice changes nothing.
    expect(reduceViewModel(state, { type: 'synced', upTo })).toBe(state);
  });

  it('counts the sequence of an event it cannot read, so it is not a hole', () => {
    const unknown = events[13]!;
    let state = replay(events.slice(0, 13));
    state = reduceViewModel(state, {
      type: 'sequence',
      sequence: unknown.sequence,
      at: unknown.timestamp,
    });
    state = replay(events.slice(14), state);
    expect(syncNeeded(state)).toBe(false);
  });

  it('keeps the flag of a sync asked for from outside until it is done', () => {
    let state = reduceViewModel(replay(events), { type: 'sync.requested' });
    expect(syncNeeded(state)).toBe(true);
    state = reduceViewModel(state, { type: 'synced', upTo: state.maxSequence });
    expect(syncNeeded(state)).toBe(false);
  });

  it('gives up following holes one by one beyond the limit, and asks for a sync', () => {
    const sparse = Array.from({ length: LIMITS.holes + 5 }, (_, index) =>
      viewEvent(1000 + index * 2, {
        type: 'conversation.updated',
        ...C1,
        payload: { conversationId: 'c1' },
      }),
    );
    const state = replay(sparse);
    expect(state.holes).toHaveLength(LIMITS.holes);
    expect(state.resync).toBe(true);
  });
});

describe('reduceViewModel: REST snapshots', () => {
  it('learns what a running step drives, and keeps the newer status an event gave', () => {
    const events = viewEvents(1, runScript({ steps: 2 }));
    // Up to the second step's start: step 1 is over, step 2 (HTTP) is running.
    const running = events.findIndex(
      (e) => e.type === 'run.step.updated' && e.payload.stepId === 'run-1-step-2',
    );
    let state = replay(events.slice(0, running + 1));
    const asOf = events.find((e) => e.type === 'run.step.updated')!.sequence;
    state = reduceViewModel(state, {
      type: 'snapshot',
      asOf,
      snapshot: {
        runs: [
          {
            runId: 'run-1',
            // REST was read before step 2 began to matter: it still says step 1 is running.
            steps: [
              runStep('run-1-step-1', { index: 0, status: 'running' }),
              httpStep('run-1-step-2', { index: 1, status: 'running' }),
            ],
          },
        ],
      },
    });
    const run = state.runs['run-1']!;
    expect(run.steps['run-1-step-1']).toMatchObject({ status: 'succeeded', surface: 'ui' });
    expect(run.steps['run-1-step-2']).toMatchObject({ status: 'running', surface: 'api' });
    expect(selectFocus(state, scope('run-1'))).toMatchObject({
      kind: 'api_step',
      panel: 'api_inspector',
      target: { runId: 'run-1', stepId: 'run-1-step-2', caseId: 'run-1-case-1' },
    });
  });

  it('rebuilds a conversation from REST alone (a reload)', () => {
    const state = reduceViewModel(initialViewModelState, {
      type: 'snapshot',
      asOf: null,
      snapshot: {
        conversation: {
          conversationId: 'c1',
          ...conversationWorkspace({
            drafts: [skillDraft('d1')],
            questions: [agentQuestion('q1', { agentId: 'ornek-ui-ajani', testRunId: 'run-1' })],
          }),
          agentRuns: [agentRun('agent-run-1', { agentId: 'ornek-ui-ajani', conversationId: 'c1' })],
        },
        runs: [
          {
            runId: 'run-1',
            run: testRun('run-1', { state: 'waiting_for_input' }),
            cases: [testCase('case-1', { state: 'running' })],
            steps: [runStep('step-1', { index: 0, status: 'succeeded' })],
            failures: [
              assertion('as-1', { status: 'failed', stepId: 'step-1', evidenceIds: ['e1'] }),
            ],
          },
        ],
      },
    });
    const focus = selectFocus(state, scope());
    expect(focus).toMatchObject({
      kind: 'question',
      panel: 'user_input_request',
      target: { questionId: 'q1', conversationId: 'c1', runId: 'run-1' },
      priority: 100,
      // Not an event that just happened.
      sourceSequence: null,
    });
    expect(selectActiveAgents(state, { conversationId: 'c1' })).toEqual([
      {
        agentId: 'ornek-ui-ajani',
        runId: 'run-1',
        state: 'waiting_for_input',
        agentRunId: 'agent-run-1',
      },
    ]);
    // Applying the same snapshot again changes nothing that is read.
    expect(syncNeeded(state)).toBe(false);
  });

  it('lets an event newer than the read win, and removes what REST no longer lists', () => {
    const events = viewEvents(1, [
      {
        type: 'workspace.draft.updated',
        ...C1,
        payload: {
          draftId: 'old',
          conversationId: 'c1',
          kind: 'skill',
          iteration: 1,
          status: 'draft',
        },
      },
      {
        type: 'workspace.draft.updated',
        ...C1,
        payload: {
          draftId: 'kept',
          conversationId: 'c1',
          kind: 'skill',
          iteration: 3,
          status: 'saved',
        },
      },
    ]);
    const state = reduceViewModel(replay(events), {
      type: 'snapshot',
      asOf: 1,
      snapshot: {
        conversation: {
          conversationId: 'c1',
          drafts: [skillDraft('kept', { iteration: 2, status: 'draft' })],
          questions: [],
          agentRuns: [],
        },
      },
    });
    expect(state.drafts.old).toBeUndefined();
    expect(state.drafts.kept).toMatchObject({ iteration: 3, status: 'saved', seq: 2 });
  });
});

describe('selectFocus', () => {
  it('K-451: of the questions answered in the chat only a released one is a candidate (no card came for it)', () => {
    const ask = (sequence: number, questionId: string) =>
      viewEvent(sequence, {
        type: 'question.asked',
        ...C1,
        runId: `agent-run-${questionId}`,
        agentId: 'ornek-ui-ajani',
        payload: { questionId, conversationId: 'c1', messageId: 'a1', testRunId: null },
      });
    const state = replay([ask(1, 'q1'), ask(2, 'q2')]);
    const inChat = { ...scope(), questionsInChat: true };
    expect(selectFocus(state, inChat)).toBeNull();
    // q1 was asked first and comes first in the table, but it is pinned: q2 is the candidate.
    expect(selectFocus(state, { ...inChat, releasedQuestions: ['q2'] })).toMatchObject({
      kind: 'question',
      priority: 100,
      target: { questionId: 'q2' },
    });
    expect(
      selectFocus(state, { ...inChat, releasedQuestions: ['q1', 'q2'] })?.target,
    ).toMatchObject({ questionId: 'q1' });
    // Outside the chat the list means nothing: every open question is a candidate.
    expect(selectFocus(state, { ...scope(), releasedQuestions: [] })?.target).toMatchObject({
      questionId: 'q1',
    });
  });

  it('K-451: a question answered in the chat is not a candidate; everything else keeps its place in the table', () => {
    const kindsOf = (questionsInChat: boolean) => {
      const kinds: string[] = [];
      let state: ViewModelState = initialViewModelState;
      for (const event of story()) {
        state = reduceViewModel(state, { type: 'event', event });
        const kind = selectFocus(state, { ...scope(), questionsInChat })?.kind ?? 'none';
        if (kinds.at(-1) !== kind) kinds.push(kind);
      }
      return kinds;
    };
    const withPanel = kindsOf(false);
    const inChat = kindsOf(true);
    expect(withPanel).toContain('question');
    expect(inChat).not.toContain('question');
    // The same story without its question: what stood before it (the failure) simply stays.
    const expected: string[] = [];
    for (const kind of withPanel) {
      if (kind !== 'question' && expected.at(-1) !== kind) expected.push(kind);
    }
    expect(inChat).toEqual(expected);
  });

  it('follows the priority table as a conversation goes on', () => {
    const kinds: string[] = [];
    let state: ViewModelState = initialViewModelState;
    for (const event of story()) {
      state = reduceViewModel(state, { type: 'event', event });
      const kind = selectFocus(state, scope())?.kind ?? 'none';
      if (kinds.at(-1) !== kind) kinds.push(kind);
    }
    expect(kinds).toEqual([
      'none',
      'skill_draft',
      // run-1 is created: the drafts written before it are its past, nothing new yet …
      'none',
      // … then browser and HTTP steps in turn (the tool call names the surface) …
      'ui_step',
      'api_step',
      'ui_step',
      // … its third step's assertion fails: the failure beats the steps while the test is open,
      'failed_assertion',
      // the agent asks: a question beats everything,
      'question',
      // answered: back to the failure of the test that is still open.
      'failed_assertion',
      // The failed test is closed and the run goes on: back to what it is working on.
      'ui_step',
      // run-1 is over: its summary. The drafts written before it began are its past.
      'run_summary',
      // run-2 begins (nothing to show until its first step) and ends, on its own summary.
      'none',
      'ui_step',
      'api_step',
      'ui_step',
      'run_summary',
    ]);
  });

  it('prefers a skill draft to a plan, a plan to a summary, and the newest among equals', () => {
    const draft = (seq: number, draftId: string, kind: 'skill' | 'agent' | 'plan' | 'selection') =>
      viewEvent(seq, {
        type: 'workspace.draft.updated',
        ...C1,
        payload: { draftId, conversationId: 'c1', kind, iteration: 1, status: 'draft' },
      });
    let state = replay([draft(1, 'sel', 'selection'), draft(2, 'plan', 'plan')]);
    expect(selectFocus(state, scope())).toMatchObject({
      kind: 'plan',
      panel: 'test_plan',
      priority: 40,
    });
    state = replay([draft(3, 'sk', 'skill')], state);
    expect(selectFocus(state, scope())).toMatchObject({ kind: 'skill_draft', priority: 50 });
    state = replay([draft(4, 'ag', 'agent'), draft(5, 'plan2', 'plan')], state);
    expect(selectFocus(state, scope())).toMatchObject({
      kind: 'agent_draft',
      panel: 'agent_editor',
      target: { draftId: 'ag', conversationId: 'c1' },
      sourceSequence: 4,
    });
    // A run that ended after them comes after them: its summary is the news …
    state = replay(viewEvents(6, runScript({ steps: 1, finish: true })), state);
    expect(selectFocus(state, scope())).toMatchObject({
      kind: 'run_summary',
      panel: 'run_summary',
      target: { runId: 'run-1' },
      priority: 30,
    });
    // … and is what a run scope shows.
    expect(selectFocus(state, scope('run-1'))).toMatchObject({ kind: 'run_summary' });
    // A draft written after the run ended is newer news, and beats the summary by priority.
    state = replay([draft(50, 'plan3', 'plan')], state);
    expect(selectFocus(state, scope())).toMatchObject({
      kind: 'plan',
      target: { draftId: 'plan3' },
    });
    // The run scope still shows its summary.
    expect(selectFocus(state, scope('run-1'))).toMatchObject({ kind: 'run_summary' });
  });

  it('ends a run that began with a plan on its summary, not on the plan (F5-02)', () => {
    const turn: ExecutionEventInput[] = [
      {
        type: 'message.created',
        ...C1,
        payload: { conversationId: 'c1', messageId: 'u1', role: 'user' },
      },
      // The agent submits its plan first (`plan.submit`): the plan comes to the front.
      {
        type: 'workspace.draft.updated',
        ...C1,
        payload: {
          draftId: 'plan-1',
          conversationId: 'c1',
          kind: 'plan',
          iteration: 1,
          status: 'draft',
        },
      },
    ];
    // Then it starts the run: browser and HTTP steps, the third step's assertion fails, the
    // run goes on and ends.
    const run = runScript({ runId: 'run-1', steps: 5, failAt: 3, finish: true });
    const events = viewEvents(1, [...turn, ...run]);
    const kinds: string[] = [];
    let state: ViewModelState = initialViewModelState;
    for (const event of events) {
      state = reduceViewModel(state, { type: 'event', event });
      const focus = selectFocus(state, scope());
      const kind = focus?.kind ?? 'none';
      if (kinds.at(-1) !== kind) kinds.push(kind);
    }
    expect(kinds).toEqual([
      'none',
      'plan',
      // The run started: the plan it carries out is no longer news (nothing new to show yet).
      'none',
      'ui_step',
      'api_step',
      'ui_step',
      'failed_assertion',
      'ui_step',
      // The run is over: its summary, not the plan the turn began with.
      'run_summary',
    ]);
    expect(selectFocus(state, scope())).toMatchObject({
      kind: 'run_summary',
      panel: 'run_summary',
      target: { runId: 'run-1' },
    });
    // The same when the plan is revised during the run (the revision is older than the end) …
    const during = viewEvents(1, [...turn, ...run.slice(0, -2)]);
    const revised = replay([
      ...during,
      ...viewEvents(during.length + 1, [
        {
          type: 'workspace.draft.updated',
          ...C1,
          payload: {
            draftId: 'plan-1',
            conversationId: 'c1',
            kind: 'plan',
            iteration: 2,
            status: 'draft',
          },
        },
        ...run.slice(-2),
      ]),
    ]);
    expect(selectFocus(revised, scope())?.kind).toBe('run_summary');
    // … the same when the state is rebuilt from the event log in any order …
    expect(selectFocus(replay(shuffled(events, 7)), scope())?.kind).toBe('run_summary');
    // … and a question still comes first.
    const asked = replay(
      [
        viewEvent(600, {
          type: 'question.asked',
          ...C1,
          runId: 'agent-run-1',
          agentId: 'ornek-ui-ajani',
          payload: { questionId: 'q9', conversationId: 'c1', messageId: 'a9', testRunId: null },
        }),
      ],
      state,
    );
    expect(selectFocus(asked, scope())?.kind).toBe('question');
  });

  it('does not let a plan known from REST alone hide the summary of a run that ended after it', () => {
    const state = reduceViewModel(initialViewModelState, {
      type: 'snapshot',
      asOf: null,
      snapshot: {
        conversation: {
          conversationId: 'c1',
          ...conversationWorkspace({
            drafts: [
              planDraft('plan-1', { conversationId: 'c1', updatedAt: '2026-12-19T09:00:00.000Z' }),
            ],
          }),
          agentRuns: [],
        },
        runs: [
          {
            runId: 'run-1',
            run: testRun('run-1', {
              state: 'completed',
              result: 'passed',
              createdAt: '2026-12-19T09:01:00.000Z',
              finishedAt: '2026-12-19T09:05:00.000Z',
            }),
          },
        ],
      },
    });
    expect(selectFocus(state, scope())?.kind).toBe('run_summary');
  });

  it('counts drafts and summaries only as news of the current turn', () => {
    const user = (seq: number) =>
      viewEvent(seq, {
        type: 'message.created',
        ...C1,
        payload: { conversationId: 'c1', messageId: `u${seq}`, role: 'user' },
      });
    let state = replay(
      viewEvents(1, [
        {
          type: 'workspace.draft.updated',
          ...C1,
          payload: {
            draftId: 'sk',
            conversationId: 'c1',
            kind: 'skill',
            iteration: 1,
            status: 'draft',
          },
        },
      ]),
    );
    expect(selectFocus(state, scope())?.kind).toBe('skill_draft');
    // The user moves on: the old unsaved draft does not hide the run's summary …
    state = replay([user(2), ...viewEvents(3, runScript({ steps: 1, finish: true }))], state);
    expect(selectFocus(state, scope())).toMatchObject({ kind: 'run_summary' });
    // … and after the next message nothing is news: keep what is shown.
    state = replay([user(100)], state);
    expect(selectFocus(state, scope())).toBeNull();
  });

  it('keeps two runs apart: a run scope never hears the other run', () => {
    const one = viewEvents(1, runScript({ runId: 'run-1', steps: 2 }));
    let state = replay(one);
    const before = selectFocus(state, scope('run-1'));
    expect(before).toMatchObject({ kind: 'api_step', target: { runId: 'run-1' } });

    // A second run of the same conversation: steps, a failure, a question, its end.
    const two = viewEvents(200, [
      ...runScript({ runId: 'run-2', steps: 3, failAt: 2 }),
      {
        type: 'question.asked',
        ...C1,
        runId: 'agent-run-2',
        agentId: 'ornek-ui-ajani',
        payload: { questionId: 'q2', conversationId: 'c1', messageId: 'm', testRunId: 'run-2' },
      },
    ]);
    for (const event of two) {
      state = reduceViewModel(state, { type: 'event', event });
      expect(selectFocus(state, scope('run-1'))).toEqual(before);
    }
    expect(selectFocus(state, scope('run-2'))).toMatchObject({
      kind: 'question',
      target: { questionId: 'q2', runId: 'run-2' },
    });
    // And a run of another conversation changes nothing in this one.
    const other = viewEvents(400, runScript({ conversationId: 'c2', runId: 'run-9', failAt: 1 }));
    const here = selectFocus(state, scope());
    state = replay(other, state);
    expect(selectFocus(state, scope())).toEqual(here);
    expect(selectFocus(state, scope('run-1'))).toEqual(before);
    expect(selectFocus(state, { conversationId: 'c2' })).toMatchObject({
      kind: 'failed_assertion',
      target: { runId: 'run-9' },
    });
  });

  it('cancelling one run leaves the other as it was', () => {
    let state = replay([
      ...viewEvents(
        1,
        runScript({ runId: 'run-1', agentRunId: 'ar-1', agentId: 'ajan-a', steps: 1 }),
      ),
      ...viewEvents(
        100,
        runScript({ runId: 'run-2', agentRunId: 'ar-2', agentId: 'ajan-b', steps: 2 }),
      ),
    ]);
    // Two runs alive at once: each agent run's own events name its test run (no REST needed).
    expect(selectActiveAgents(state, { conversationId: 'c1' })).toEqual([
      { agentId: 'ajan-a', runId: 'run-1', state: 'running', agentRunId: 'ar-1' },
      { agentId: 'ajan-b', runId: 'run-2', state: 'running', agentRunId: 'ar-2' },
    ]);
    state = reduceViewModel(state, {
      type: 'snapshot',
      asOf: state.maxSequence,
      snapshot: {
        runs: [
          { runId: 'run-1', run: testRun('run-1', { agentRunId: 'ar-1' }) },
          { runId: 'run-2', run: testRun('run-2', { agentRunId: 'ar-2' }) },
        ],
      },
    });
    const before = selectFocus(state, scope('run-2'));
    const agentsBefore = selectActiveAgents(state, { conversationId: 'c1' });
    expect(agentsBefore).toEqual([
      { agentId: 'ajan-a', runId: 'run-1', state: 'running', agentRunId: 'ar-1' },
      { agentId: 'ajan-b', runId: 'run-2', state: 'running', agentRunId: 'ar-2' },
    ]);
    state = replay(
      viewEvents(300, [
        {
          type: 'run.state',
          ...C1,
          runId: 'run-1',
          payload: {
            runId: 'run-1',
            conversationId: 'c1',
            state: 'cancelled',
            pausePending: false,
            result: null,
          },
        },
        {
          type: 'agent.run.cancelled',
          ...C1,
          runId: 'ar-1',
          agentId: 'ajan-a',
          payload: {
            runId: 'ar-1',
            agentId: 'ajan-a',
            conversationId: 'c1',
            messageId: 'run-1-m1',
            parentRunId: null,
            reason: 'user',
          },
        },
      ]),
      state,
    );
    expect(selectFocus(state, scope('run-2'))).toEqual(before);
    expect(selectActiveAgents(state, { conversationId: 'c1' })).toEqual([agentsBefore[1]]);
    expect(selectFocus(state, scope('run-1'))).toMatchObject({ kind: 'run_summary' });
  });

  it('drops a question once it is answered or dismissed, and never brings it back', () => {
    const asked = viewEvent(1, {
      type: 'question.asked',
      ...C1,
      runId: 'ar-1',
      agentId: 'ornek-ajan',
      payload: { questionId: 'q1', conversationId: 'c1', messageId: 'm1', testRunId: null },
    });
    const closed = (seq: number, status: 'answered' | 'dismissed') =>
      viewEvent(seq, {
        type: 'question.answered',
        ...C1,
        payload: { questionId: 'q1', conversationId: 'c1', status, testRunId: null },
      });
    let state = replay([asked]);
    expect(selectFocus(state, scope())).toMatchObject({ kind: 'question', sourceSequence: 1 });

    for (const status of ['answered', 'dismissed'] as const) {
      state = replay([asked, closed(2, status)]);
      expect(selectFocus(state, scope())).toBeNull();
      // The events crossed: the question was closed before its asking was heard.
      expect(selectFocus(replay([closed(2, status), asked]), scope())).toBeNull();
      // A stale REST answer that still says "open" does not reopen it either.
      const stale = reduceViewModel(state, {
        type: 'snapshot',
        asOf: 5,
        snapshot: { questions: [agentQuestion('q1', { status: 'open' })] },
      });
      expect(stale.questions.q1!.status).toBe(status);
      expect(selectFocus(stale, scope())).toBeNull();
    }
  });

  it('keeps the first open question in front until it is answered', () => {
    const ask = (seq: number, questionId: string) =>
      viewEvent(seq, {
        type: 'question.asked',
        ...C1,
        payload: { questionId, conversationId: 'c1', messageId: 'm1', testRunId: null },
      });
    let state = replay([ask(1, 'q1'), ask(2, 'q2')]);
    expect(selectFocus(state, scope())?.target.questionId).toBe('q1');
    state = replay(
      [
        viewEvent(3, {
          type: 'question.answered',
          ...C1,
          payload: { questionId: 'q1', conversationId: 'c1', status: 'answered', testRunId: null },
        }),
      ],
      state,
    );
    expect(selectFocus(state, scope())?.target.questionId).toBe('q2');
  });

  it('suggests nothing without a scope', () => {
    const state = replay(story());
    expect(selectFocus(state, { conversationId: null })).toBeNull();
    expect(selectFocus(state, { conversationId: 'nobody' })).toBeNull();
    expect(selectActiveAgents(state, { conversationId: null })).toEqual([]);
  });
});

describe('activity', () => {
  it('keeps a bounded copy of a large event as the raw detail of its line', () => {
    const toolRef = {
      conversationId: 'c1',
      messageId: 'm1',
      runId: 'agent-1',
      toolUseId: 't1',
      tool: 'http.request',
    };
    const small = viewEvent(1, {
      type: 'tool.started',
      ...C1,
      runId: 'agent-1',
      payload: { ...toolRef, summary: 'kısa' },
    });
    const large = viewEvent(2, {
      type: 'tool.started',
      ...C1,
      runId: 'agent-1',
      payload: { ...toolRef, toolUseId: 't2', summary: 'ş'.repeat(RAW_EVENT_MAX * 2) },
    });
    expect(boundedRaw(small)).toBe(small);
    const raw = boundedRaw(large) as { id: string; json: string; truncated: number };
    expect(raw.id).toBe(large.id);
    expect(raw.json.length).toBe(RAW_EVENT_MAX);
    expect(raw.truncated).toBeGreaterThan(RAW_EVENT_MAX);
    const state = replay([small, large]);
    const lines = state.activity['c:c1']!;
    expect(JSON.stringify(lines.at(-1)!.raw).length).toBeLessThan(RAW_EVENT_MAX + 400);
  });

  it('says in short Turkish sentences what happened, oldest first', () => {
    const state = replay(viewEvents(1, runScript({ steps: 2, failAt: 2, finish: true })));
    const lines = selectActivity(state, scope());
    expect(lines.map((line) => line.text)).toEqual([
      'Çalışmaya başladı',
      'Test koşusu oluşturuldu',
      'Koşu planlanıyor',
      'Koşu ortamı hazırlanıyor',
      'Koşu sürüyor',
      'Yeni teste başlandı',
      'Sayfada işlem yapıyor',
      'Adım 1 yürütülüyor',
      'Doğrulama geçti',
      'Kanıt eklendi: ekran görüntüsü',
      'API isteği gönderiyor',
      'Adım 2 yürütülüyor',
      'Doğrulama başarısız',
      'Kanıt eklendi: HTTP isteği ve yanıtı',
      'Test bitti: başarısız',
      'Koşu bitti: başarısız',
      'İşini bitirdi',
    ]);
    expect(lines.find((line) => line.text === 'Doğrulama başarısız')).toMatchObject({
      tone: 'danger',
      runId: 'run-1',
      agentId: null,
    });
    // A tool call names no test run; it is put with the run its agent run works in.
    expect(lines.find((line) => line.text === 'Sayfada işlem yapıyor')).toMatchObject({
      tone: 'ai',
      runId: 'run-1',
      agentId: 'ornek-ui-ajani',
    });
    // The raw event is there for the optional detail.
    expect(lines[0]!.raw).toMatchObject({ type: 'agent.run.started', sequence: 1 });
    expect(new Set(lines.map((line) => line.id)).size).toBe(lines.length);
  });

  it('narrows to one run and to one agent', () => {
    const state = replay([
      ...viewEvents(
        1,
        runScript({ runId: 'run-1', agentRunId: 'ar-1', agentId: 'ajan-a', steps: 2 }),
      ),
      ...viewEvents(
        100,
        runScript({ runId: 'run-2', agentRunId: 'ar-2', agentId: 'ajan-b', steps: 2 }),
      ),
    ]);
    // Both runs are alive at once: every line carries the test run its event named.
    const told = state;
    const all = selectActivity(told, scope());
    const one = selectActivity(told, scope('run-1'));
    const two = selectActivity(told, scope('run-2'));
    expect(one.length).toBeGreaterThan(5);
    expect(one.every((line) => line.runId === 'run-1')).toBe(true);
    expect(two.every((line) => line.runId === 'run-2')).toBe(true);
    // Only the two "agent started" lines name no test run: the runs did not exist yet.
    const unbound = all.filter((line) => line.runId === null);
    expect(unbound.map((line) => line.text)).toEqual(['Çalışmaya başladı', 'Çalışmaya başladı']);
    expect(one.length + two.length).toBe(all.length - unbound.length);
    expect(
      one.some(
        (line) =>
          line.agentId === 'ajan-a' && (line.raw as { type: string }).type === 'tool.started',
      ),
    ).toBe(true);

    const agent = selectActivity(told, { conversationId: 'c1', agentId: 'ajan-b' });
    expect(agent.length).toBeGreaterThan(0);
    expect(agent.every((line) => line.agentId === 'ajan-b')).toBe(true);
    // With the run too, the run's own lines (which name no agent) come along.
    const both = selectActivity(told, { conversationId: 'c1', runId: 'run-2', agentId: 'ajan-b' });
    expect(both).toEqual(two);
    // Events recorded before FAZ 5 name no test run on tool lines: nothing is guessed for
    // them, so with two overlapping runs such a line is in neither run's list.
    const old = replay([
      ...viewEvents(1, runScript({ runId: 'run-1', agentRunId: 'ar-1', steps: 2, legacy: true })),
      ...viewEvents(100, runScript({ runId: 'run-2', agentRunId: 'ar-2', steps: 2, legacy: true })),
    ]);
    expect(
      selectActivity(old, scope('run-2')).some((line) =>
        /tool\./.test((line.raw as { type: string }).type),
      ),
    ).toBe(false);
    // Another conversation sees none of it.
    expect(selectActivity(told, { conversationId: 'c2' })).toEqual([]);
    expect(selectActivity(told, { conversationId: null })).toEqual([]);
  });

  it('returns the newest lines up to the limit, and shows a repeated run state once', () => {
    const state = replay(
      viewEvents(1, [
        ...runScript({ steps: 3 }),
        ...[1, 2].map((): ExecutionEventInput => ({
          type: 'run.state',
          ...C1,
          runId: 'run-1',
          payload: {
            runId: 'run-1',
            conversationId: 'c1',
            state: 'paused',
            pausePending: false,
            result: null,
          },
        })),
      ]),
    );
    const all = selectActivity(state, scope());
    expect(all.filter((line) => line.text === 'Koşu duraklatıldı')).toHaveLength(1);
    const few = selectActivity(state, scope(), 3);
    expect(few).toEqual(all.slice(-3));
    expect(selectActivity(state, scope(), 0)).toEqual([]);
  });

  it('keeps at most ACTIVITY_LIMIT lines per conversation, whatever the stream length', () => {
    const tick = (index: number): ExecutionEventInput => ({
      type: 'run.step.updated',
      ...C1,
      runId: 'run-1',
      stepId: `s${index}`,
      payload: { runId: 'run-1', stepId: `s${index}`, caseId: null, index, status: 'running' },
    });
    const events = viewEvents(
      1,
      Array.from({ length: 2000 }, (_, index) => tick(index)),
    );
    const state = replay(events);
    const lines = state.activity['c:c1']!;
    expect(lines).toHaveLength(ACTIVITY_LIMIT);
    expect(lines[0]!.sequence).toBe(2000 - ACTIVITY_LIMIT + 1);
    expect(lines.at(-1)!.sequence).toBe(2000);
    expect(selectActivity(state, scope(), 10_000)).toHaveLength(ACTIVITY_LIMIT);
    // Steps too: only the newest are kept.
    expect(Object.keys(state.runs['run-1']!.steps)).toHaveLength(LIMITS.stepsPerRun);
    expect(state.runs['run-1']!.steps.s1999).toBeDefined();
    // An event older than the window changes no line.
    const old = viewEvent(0, tick(5000));
    expect(reduceViewModel(state, { type: 'event', event: old }).activity).toBe(state.activity);
  });

  it('forgets a deleted conversation', () => {
    let state = replay(story());
    const last = state.maxSequence!;
    state = replay(
      [
        viewEvent(last + 1, {
          type: 'conversation.deleted',
          ...C1,
          payload: { conversationId: 'c1' },
        }),
      ],
      state,
    );
    expect(state.activity).toEqual({});
    expect(state.runs).toEqual({});
    expect(state.questions).toEqual({});
    expect(state.drafts).toEqual({});
    expect(state.conversations).toEqual({});
  });
});

describe('reduceViewModel: size', () => {
  it('stays bounded and reports its speed over 10,000 events', () => {
    // 40 conversations, 3 runs each, long enough to pass 10,000 events.
    const inputs: ExecutionEventInput[] = [];
    for (let round = 0; inputs.length < 10_000; round += 1) {
      inputs.push(
        ...runScript({
          conversationId: `c${round % 40}`,
          runId: `run-${round}`,
          steps: 12,
          failAt: round % 3 === 0 ? 5 : 0,
          finish: round % 2 === 0,
        }),
      );
    }
    const events = viewEvents(1, inputs.slice(0, 10_000));
    replay(events.slice(0, 500)); // warm up
    const started = performance.now();
    const state = replay(events);
    const allAtOnce = performance.now() - started;
    const startedSingle = performance.now();
    let single: ViewModelState = initialViewModelState;
    for (const event of events) single = reduceViewModel(single, { type: 'event', event });
    const oneByOne = performance.now() - startedSingle;
    const startedFocus = performance.now();
    for (let index = 0; index < 100; index += 1) selectFocus(state, { conversationId: 'c1' });
    const focus = (performance.now() - startedFocus) / 100;
    const startedLines = performance.now();
    for (let index = 0; index < 100; index += 1) selectActivity(state, { conversationId: 'c1' });
    const activity = (performance.now() - startedLines) / 100;

    const lines = Object.values(state.activity).reduce((sum, bucket) => sum + bucket.length, 0);
    // Reported, not asserted: the number depends on the machine.
    console.warn(
      `[viewmodel] 10.000 olay: ${allAtOnce.toFixed(1)} ms toplu, ${oneByOne.toFixed(1)} ms tek tek ` +
        `(${((oneByOne / events.length) * 1000).toFixed(1)} µs/olay); selectFocus ${focus.toFixed(3)} ms, ` +
        `selectActivity ${activity.toFixed(3)} ms; bellekte ${Object.keys(state.runs).length} koşu, ` +
        `${Object.keys(state.agentRuns).length} ajan çalıştırması, ${lines} etkinlik satırı`,
    );
    expect(single).toEqual(state);
    expect(Object.keys(state.runs).length).toBeLessThanOrEqual(LIMITS.runs);
    expect(Object.keys(state.agentRuns).length).toBeLessThanOrEqual(LIMITS.agentRuns);
    expect(Object.keys(state.conversations).length).toBeLessThanOrEqual(LIMITS.conversations);
    for (const bucket of Object.values(state.activity)) {
      expect(bucket.length).toBeLessThanOrEqual(ACTIVITY_LIMIT);
    }
    for (const run of Object.values(state.runs)) {
      expect(Object.keys(run.steps).length).toBeLessThanOrEqual(LIMITS.stepsPerRun);
    }
    expect(syncNeeded(state)).toBe(false);
  });
});

describe('FAZ 5 event identities', () => {
  const toolRef = (tool: string, testRunId: string | null, agentRunId = 'ar-1') => ({
    conversationId: 'c1',
    messageId: 'm1',
    runId: agentRunId,
    toolUseId: `${tool}-${testRunId ?? 'none'}`,
    tool,
    testRunId,
  });
  const agentRef = (runId: string, agentId: string, parentRunId: string | null = null) => ({
    runId,
    agentId,
    conversationId: 'c1',
    messageId: 'm1',
    parentRunId,
    testRunId: null,
  });

  it('takes what a step drives, its agent and the failed assertion step from the events alone', () => {
    const state = replay(viewEvents(1, runScript({ steps: 2, failAt: 2 })));
    const run = state.runs['run-1']!;
    // No REST read happened: kind, tool and agent came with `run.step.updated`.
    expect(run.steps['run-1-step-1']).toMatchObject({ surface: 'ui', agentId: 'ornek-ui-ajani' });
    expect(run.steps['run-1-step-2']).toMatchObject({ surface: 'api', agentId: 'ornek-ui-ajani' });
    expect(run.agentRunId).toBe('agent-run-1');
    expect(run.failures['run-1-as-2']).toMatchObject({ stepId: 'run-1-step-2', evidenceId: null });
  });

  it('builds the failure focus from the failed assertion, though its step succeeded', () => {
    // `[[run-login-fail]]`: the browser step that compared the heading SUCCEEDED; what failed
    // is the assertion it recorded.
    const events = viewEvents(1, runScript({ steps: 2, failAt: 2 }));
    const state = replay(events);
    expect(state.runs['run-1']!.steps['run-1-step-2']!.status).toBe('succeeded');
    expect(selectFocus(state, scope())).toMatchObject({
      kind: 'failed_assertion',
      panel: 'failure_analysis',
      target: {
        runId: 'run-1',
        caseId: 'run-1-case-1',
        stepId: 'run-1-step-2',
        assertionId: 'run-1-as-2',
      },
    });
    const lines = selectActivity(state, scope('run-1'));
    expect(lines.filter((line) => line.tone === 'danger').map((line) => line.text)).toEqual([
      'Doğrulama başarısız',
    ]);
  });

  it('learns the test run of `run.start` from its completion, not from its start', () => {
    let state = replay(
      viewEvents(1, [
        {
          type: 'agent.run.started',
          ...C1,
          runId: 'ar-1',
          agentId: 'a',
          payload: agentRef('ar-1', 'a'),
        },
        {
          type: 'tool.started',
          ...C1,
          runId: 'ar-1',
          agentId: 'a',
          payload: { ...toolRef('run.start', null), summary: '' },
        },
      ]),
    );
    expect(testRunOf(state, 'ar-1')).toBeNull();
    state = replay(
      viewEvents(3, [
        {
          type: 'run.created',
          ...C1,
          runId: 'run-9',
          payload: { runId: 'run-9', conversationId: 'c1', agentRunId: 'ar-1' },
        },
        {
          type: 'tool.completed',
          ...C1,
          runId: 'ar-1',
          agentId: 'a',
          payload: toolRef('run.start', 'run-9'),
        },
      ]),
      state,
    );
    expect(testRunOf(state, 'ar-1')).toBe('run-9');
    expect(selectActiveAgents(state, { conversationId: 'c1' })).toEqual([
      { agentId: 'a', runId: 'run-9', state: 'running', agentRunId: 'ar-1' },
    ]);
    // The same in any order.
    const all = viewEvents(1, [
      {
        type: 'agent.run.started',
        ...C1,
        runId: 'ar-1',
        agentId: 'a',
        payload: agentRef('ar-1', 'a'),
      },
      {
        type: 'tool.started',
        ...C1,
        runId: 'ar-1',
        agentId: 'a',
        payload: { ...toolRef('run.start', null), summary: '' },
      },
      {
        type: 'run.created',
        ...C1,
        runId: 'run-9',
        payload: { runId: 'run-9', conversationId: 'c1', agentRunId: 'ar-1' },
      },
      {
        type: 'tool.completed',
        ...C1,
        runId: 'ar-1',
        agentId: 'a',
        payload: toolRef('run.start', 'run-9'),
      },
    ]);
    expect(testRunOf(replay([...all].reverse()), 'ar-1')).toBe('run-9');
  });

  it('guesses no test run for a delegated agent run that named none', () => {
    const state = replay(
      viewEvents(1, [
        ...runScript({ runId: 'run-1', agentRunId: 'ar-1', agentId: 'a', steps: 1 }),
        // A delegated run in the same conversation while run-1 is the only live run: its own
        // events say it works in no test run, and that is what is shown.
        {
          type: 'agent.run.started',
          ...C1,
          runId: 'ar-2',
          agentId: 'b',
          payload: agentRef('ar-2', 'b', 'ar-1'),
        },
        {
          type: 'tool.started',
          ...C1,
          runId: 'ar-2',
          agentId: 'b',
          payload: { ...toolRef('browser.open', null, 'ar-2'), summary: '' },
        },
      ]),
    );
    expect(testRunOf(state, 'ar-2')).toBeNull();
    expect(selectActiveAgents(state, { conversationId: 'c1' })).toEqual([
      { agentId: 'a', runId: 'run-1', state: 'running', agentRunId: 'ar-1' },
      { agentId: 'b', runId: null, state: 'running', agentRunId: 'ar-2' },
    ]);
    // Its browser call is not run-1's: the run scope neither lists nor follows it.
    expect(selectActivity(state, scope('run-1')).some((line) => line.agentId === 'b')).toBe(false);
    expect(selectFocus(state, scope('run-1'))).toMatchObject({
      target: { stepId: 'run-1-step-1' },
    });
  });

  it('keeps a run without a conversation in its own bucket, by its test run id', () => {
    const rerun: ExecutionEventInput[] = [
      {
        type: 'run.created',
        runId: 'run-7',
        payload: { runId: 'run-7', conversationId: null, agentRunId: null },
      },
      {
        type: 'run.state',
        runId: 'run-7',
        payload: {
          runId: 'run-7',
          conversationId: null,
          state: 'running',
          pausePending: false,
          result: null,
        },
      },
      {
        type: 'run.step.updated',
        runId: 'run-7',
        stepId: 's1',
        payload: {
          runId: 'run-7',
          stepId: 's1',
          caseId: null,
          index: 0,
          status: 'running',
          kind: 'http',
          tool: 'http.request',
          agentId: null,
        },
      },
    ];
    const state = replay(viewEvents(1, rerun));
    expect(Object.keys(state.activity)).toEqual(['r:run-7']);
    expect(selectActivity(state, { conversationId: null, runId: 'run-7' }).length).toBe(3);
    expect(selectFocus(state, { conversationId: null, runId: 'run-7' })).toMatchObject({
      kind: 'api_step',
      target: { runId: 'run-7', stepId: 's1' },
    });
  });
});

describe('reduceViewModel: replay from the event log', () => {
  const history = viewEvents(1, runScript({ steps: 3, failAt: 2 }));

  it('folds a scoped page in without opening holes or moving the stream range', () => {
    // A scoped page rightly skips other scopes' sequences.
    const scoped = history.filter((_, index) => index % 3 !== 1);
    const state = reduceViewModel(initialViewModelState, { type: 'replay', events: scoped });
    expect(state.minSequence).toBeNull();
    expect(state.maxSequence).toBeNull();
    expect(syncNeeded(state)).toBe(false);
    expect(state.activity['c:c1']!.length).toBeGreaterThan(5);
  });

  it('gives the same records and lines as the stream, and replaying twice changes nothing', () => {
    const live = replay(history);
    const once = reduceViewModel(initialViewModelState, { type: 'replay', events: history });
    const twice = reduceViewModel(once, { type: 'replay', events: history });
    expect(twice).toEqual(once);
    expect(once.runs).toEqual(live.runs);
    expect(once.agentRuns).toEqual(live.agentRuns);
    expect(once.activity).toEqual(live.activity);
    // Replayed, then delivered by the stream as well: still each line once.
    const both = replay(history, once);
    expect(both.activity).toEqual(live.activity);
    expect(both.runs).toEqual(live.runs);
  });

  it('fills a hole of the stream and leaves delivered events alone', () => {
    const delivered = [...history.slice(0, 4), ...history.slice(10)];
    const state = replay(delivered);
    expect(syncNeeded(state)).toBe(true);
    const filled = reduceViewModel(state, { type: 'replay', events: history });
    expect(syncNeeded(filled)).toBe(false);
    expect(filled.activity).toEqual(replay(history).activity);
    const settled = reduceViewModel(filled, {
      type: 'synced',
      upTo: filled.maxSequence,
      recovered: true,
    });
    expect(settled.gapMarks).toEqual([]);
  });

  it('marks no gap when the lost events were read back, and one when they were not', () => {
    const state = replay([history[0]!, history[8]!]);
    const recovered = reduceViewModel(state, {
      type: 'synced',
      upTo: state.maxSequence,
      recovered: true,
    });
    expect(recovered.holes).toEqual([]);
    expect(recovered.gapMarks).toEqual([]);
    const lost = reduceViewModel(state, { type: 'synced', upTo: state.maxSequence });
    expect(lost.gapMarks).toHaveLength(1);
  });

  it('calls a suggestion read back from the log read back, and a live one live', () => {
    const state = reduceViewModel(initialViewModelState, { type: 'replay', events: history });
    expect(selectFocus(state, scope())).toMatchObject({
      kind: 'failed_assertion',
      sourceSequence: null,
    });
    // The stream then delivers a newer step: that one was watched.
    const live = replay(
      [
        viewEvent(200, {
          type: 'run.case.updated',
          ...C1,
          runId: 'run-1',
          payload: { runId: 'run-1', caseId: 'run-1-case-1', state: 'finished', result: 'failed' },
        }),
        viewEvent(201, {
          type: 'run.step.updated',
          ...C1,
          runId: 'run-1',
          stepId: 's9',
          payload: {
            runId: 'run-1',
            stepId: 's9',
            caseId: null,
            index: 9,
            status: 'running',
            kind: 'http',
            tool: 'http.request',
          },
        }),
      ],
      state,
    );
    expect(selectFocus(live, scope())).toMatchObject({ kind: 'api_step', sourceSequence: 201 });
  });
});
