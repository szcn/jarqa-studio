import type { ExecutionEvent } from '@studio/contracts';
import { activityEntry, insertEntry } from './activity';
import {
  bucketKey,
  initialViewModelState,
  isTerminal,
  LIMITS,
  surfaceOf,
  toolSurface,
  type AgentRunStatus,
  type AgentRunView,
  type ConversationSnapshot,
  type DraftView,
  type QuestionSnapshot,
  type QuestionView,
  type RunSnapshot,
  type RunView,
  type SequenceHole,
  type StepView,
  type ViewAction,
  type ViewModelState,
} from './state';

/**
 * The view model's one writer: `(state, action) → state`, pure. No clock, no randomness, no
 * I/O: times come from the events, so the same actions always give the same state.
 *
 * Order and repetition:
 * - an event whose sequence was already taken in is dropped (the same state object comes
 *   back): the server gives id and sequence together, so a repeated id is a repeated sequence;
 * - an event that arrives late is put where its sequence says: every record remembers the
 *   sequence that last wrote it (`stamp`) and ignores older writes, activity lines are kept
 *   sorted; so any arrival order of the same events ends in the same state;
 * - a sequence nobody delivered is a hole (`holes`); while one is open `syncNeeded` is true.
 *   A late event closes its hole; a `synced` action (the scopes on screen were read again from
 *   REST) settles the rest.
 */
export function reduceViewModel(state: ViewModelState, action: ViewAction): ViewModelState {
  switch (action.type) {
    case 'event':
      return applyEvent(state, action.event);
    case 'events': {
      let next = state;
      for (const event of action.events) next = applyEvent(next, event);
      return next;
    }
    case 'sequence': {
      if (!Number.isInteger(action.sequence) || action.sequence < 0) return state;
      return admit(state, action.sequence, action.at) ?? state;
    }
    case 'snapshot':
      return applySnapshot(state, action.asOf ?? NEVER, action.snapshot);
    case 'replay': {
      let next = state;
      for (const event of action.events) next = replayEvent(next, event);
      return next;
    }
    case 'synced':
      return settle(state, action.upTo, action.recovered === true);
    case 'sync.requested':
      return state.resync ? state : { ...state, resync: true };
    case 'reset':
      return initialViewModelState;
  }
}

/** Stamp of a record nothing has written yet; lower than any sequence. */
const NEVER = -1;

/* ------------------------------------------------------------ sequence */

/** Takes the sequence in; null when it was already seen (a duplicate). */
function admit(state: ViewModelState, sequence: number, at: string): ViewModelState | null {
  const { minSequence: min, maxSequence: max } = state;
  if (min === null || max === null) {
    return { ...state, minSequence: sequence, maxSequence: sequence };
  }
  if (sequence > max) {
    const holes =
      sequence > max + 1 ? [...state.holes, { from: max + 1, to: sequence - 1, at }] : state.holes;
    return limitHoles({ ...state, maxSequence: sequence, holes });
  }
  if (sequence < min) {
    const holes =
      sequence < min - 1 ? [{ from: sequence + 1, to: min - 1, at }, ...state.holes] : state.holes;
    return limitHoles({ ...state, minSequence: sequence, holes });
  }
  const index = state.holes.findIndex((hole) => sequence >= hole.from && sequence <= hole.to);
  if (index === -1) return null;
  const hole = state.holes[index]!;
  const pieces: SequenceHole[] = [];
  if (sequence > hole.from) pieces.push({ ...hole, to: sequence - 1 });
  if (sequence < hole.to) pieces.push({ ...hole, from: sequence + 1 });
  return {
    ...state,
    holes: [...state.holes.slice(0, index), ...pieces, ...state.holes.slice(index + 1)],
  };
}

/** Too many holes to follow one by one: the oldest are given up and a full sync is asked for. */
function limitHoles(state: ViewModelState): ViewModelState {
  if (state.holes.length <= LIMITS.holes) return state;
  return { ...state, holes: state.holes.slice(state.holes.length - LIMITS.holes), resync: true };
}

function settle(state: ViewModelState, upTo: number | null, recovered = false): ViewModelState {
  if (!state.resync && (upTo === null || state.holes.every((hole) => hole.from > upTo))) {
    return state;
  }
  if (upTo === null) return { ...state, resync: false };
  const holes: SequenceHole[] = [];
  let gapMarks = state.gapMarks;
  for (const hole of state.holes) {
    if (hole.from > upTo) {
      holes.push(hole);
      continue;
    }
    // What was lost here is not coming any more: the activity says so at this place.
    if (!recovered) gapMarks = [...gapMarks, { after: hole.from - 1, at: hole.at }];
    if (hole.to > upTo) holes.push({ ...hole, from: upTo + 1 });
  }
  gapMarks = [...gapMarks].sort((a, b) => a.after - b.after).slice(-LIMITS.gapMarks);
  return { ...state, holes, resync: false, gapMarks };
}

/* --------------------------------------------------------------- events */

function applyEvent(state: ViewModelState, event: ExecutionEvent): ViewModelState {
  // A live frame is not part of the stream: it repeats the last sequence given.
  if (event.type === 'run.frame') return state;
  if (!Number.isInteger(event.sequence) || event.sequence < 0) return state;
  const admitted = admit(state, event.sequence, event.timestamp);
  if (admitted === null) return state;
  return record(admitted, event);
}

/** An event read back from the log: folded in, without widening the stream's range. */
function replayEvent(state: ViewModelState, event: ExecutionEvent): ViewModelState {
  if (event.type === 'run.frame') return state;
  if (!Number.isInteger(event.sequence) || event.sequence < 0) return state;
  const { minSequence: min, maxSequence: max } = state;
  if (min !== null && max !== null && event.sequence >= min && event.sequence <= max) {
    // Inside what the stream covered: either it was delivered (nothing to do) or it fills a hole.
    const admitted = admit(state, event.sequence, event.timestamp);
    return admitted === null ? state : record(admitted, event);
  }
  // Older than this page (or newer than the stream got to): every write below is guarded by
  // the sequence, so folding the same event again, here or from the stream, changes nothing.
  return record(state, event);
}

/** Folds an event into the records and the activity. */
function record(state: ViewModelState, event: ExecutionEvent): ViewModelState {
  let next = fold(state, event);
  if (event.sessionId !== null && event.type !== 'conversation.deleted') {
    const userTurn = event.type === 'message.created' && event.payload.role === 'user';
    next = touchConversation(next, event.sessionId, event.sequence, userTurn);
  }
  const line = activityEntry(event);
  if (line !== null && event.type !== 'conversation.deleted') {
    next = addLine(next, line.bucket, line.entry);
  }
  return next;
}

/** Folds one event into the records. */
function fold(state: ViewModelState, event: ExecutionEvent): ViewModelState {
  const seq = event.sequence;
  const at = event.timestamp;
  switch (event.type) {
    case 'run.created':
      return writeRun(state, event.payload.runId, event.payload.conversationId, seq, (run) =>
        driver(
          run.createdSeq !== null && run.createdSeq <= seq
            ? run
            : { ...run, createdSeq: seq, createdAt: at },
          event.payload.agentRunId,
        ),
      );
    case 'run.state': {
      const { runId, conversationId, state: runState, pausePending, result } = event.payload;
      return writeRun(state, runId, conversationId, seq, (run) =>
        driver(
          seq <= run.stamp
            ? run
            : { ...run, state: runState, pausePending, result, stamp: seq, seq, at },
          event.payload.agentRunId,
        ),
      );
    }
    case 'run.case.updated': {
      const { runId, caseId, state: caseState, result } = event.payload;
      return writeRun(state, runId, event.sessionId, seq, (run) => {
        const existing = run.cases[caseId];
        if (existing !== undefined && seq <= existing.stamp) return run;
        const cases = {
          ...run.cases,
          [caseId]: { caseId, state: caseState, result, stamp: seq, seq, at },
        };
        return { ...run, cases: existing ? cases : keepNewest(cases, LIMITS.casesPerRun, byStamp) };
      });
    }
    case 'run.step.updated': {
      const { runId, stepId, caseId, index, status, kind, tool } = event.payload;
      // What a step is never changes, so the event's own word is good in any order.
      const surface =
        typeof tool !== 'string'
          ? null
          : typeof kind === 'string'
            ? surfaceOf({ kind, tool })
            : (toolSurface(tool) ?? 'other');
      const agentId = event.payload.agentId ?? null;
      return writeRun(state, runId, event.sessionId, seq, (run) => {
        const existing = run.steps[stepId];
        if (existing !== undefined && seq <= existing.stamp) {
          if (
            (existing.surface !== null || surface === null) &&
            (existing.agentId !== null || agentId === null)
          ) {
            return run;
          }
          const filled = {
            ...existing,
            surface: existing.surface ?? surface,
            agentId: existing.agentId ?? agentId,
          };
          return { ...run, steps: { ...run.steps, [stepId]: filled } };
        }
        const step: StepView = {
          stepId,
          caseId,
          index,
          status,
          surface: surface ?? existing?.surface ?? null,
          agentId: agentId ?? existing?.agentId ?? null,
          stamp: seq,
          seq,
          at,
        };
        const steps = { ...run.steps, [stepId]: step };
        return { ...run, steps: existing ? steps : keepNewest(steps, LIMITS.stepsPerRun, byIndex) };
      });
    }
    case 'run.assertion.recorded': {
      const { runId, caseId, assertionId, status } = event.payload;
      if (status !== 'failed' && status !== 'error') return state;
      return writeRun(state, runId, event.sessionId, seq, (run) => {
        const existing = run.failures[assertionId];
        // Written once: only what REST added later (step, evidence) is kept.
        const failures = {
          ...run.failures,
          [assertionId]: {
            assertionId,
            caseId,
            status,
            stepId: existing?.stepId ?? event.payload.stepId ?? null,
            evidenceId: existing?.evidenceId ?? null,
            seq,
            at,
          },
        };
        return {
          ...run,
          failures: existing ? failures : keepNewest(failures, LIMITS.failuresPerRun, byTime),
        };
      });
    }

    case 'question.asked': {
      const { questionId, conversationId, messageId, testRunId } = event.payload;
      const existing = state.questions[questionId];
      const question: QuestionView = {
        questionId,
        conversationId,
        messageId,
        testRunId: testRunId ?? existing?.testRunId ?? null,
        agentId: event.agentId ?? existing?.agentId ?? null,
        agentRunId: event.agentRunId ?? event.runId ?? existing?.agentRunId ?? null,
        // Asking never reopens: a question already closed (the events crossed) stays closed.
        status: existing?.status ?? 'open',
        stamp: Math.max(existing?.stamp ?? NEVER, seq),
        seq,
        at,
      };
      return writeRecord(state, 'questions', questionId, question, existing === undefined);
    }
    case 'question.answered': {
      const { questionId, conversationId, status, testRunId } = event.payload;
      const existing = state.questions[questionId];
      const question: QuestionView = existing
        ? { ...existing, status, stamp: Math.max(existing.stamp, seq) }
        : {
            questionId,
            conversationId,
            messageId: null,
            testRunId: testRunId ?? null,
            agentId: null,
            agentRunId: null,
            status,
            stamp: seq,
            seq: null,
            at,
          };
      return writeRecord(state, 'questions', questionId, question, existing === undefined);
    }

    case 'workspace.draft.updated': {
      const { draftId, conversationId, kind, iteration, status } = event.payload;
      const existing = state.drafts[draftId];
      if (existing !== undefined && seq <= existing.stamp) return state;
      const draft: DraftView = {
        draftId,
        conversationId,
        kind,
        iteration,
        status,
        stamp: seq,
        seq,
        at,
      };
      return writeRecord(state, 'drafts', draftId, draft, existing === undefined);
    }

    case 'agent.run.started':
    case 'agent.run.completed':
    case 'agent.run.failed':
    case 'agent.run.cancelled': {
      const { runId, agentId, conversationId, messageId, parentRunId } = event.payload;
      const existing = state.agentRuns[runId];
      const status: AgentRunStatus =
        event.type === 'agent.run.started'
          ? 'running'
          : event.type === 'agent.run.completed'
            ? 'completed'
            : event.type === 'agent.run.failed'
              ? 'failed'
              : event.payload.reason === 'shutdown'
                ? 'interrupted'
                : 'cancelled';
      const started = event.type === 'agent.run.started';
      const run: AgentRunView = {
        runId,
        agentId,
        conversationId,
        messageId,
        parentRunId,
        // Over is over: a start that arrives after the end does not bring the run back.
        status: started ? (existing?.status ?? 'running') : status,
        stamp: Math.max(existing?.stamp ?? NEVER, seq),
        startedSeq: started ? seq : (existing?.startedSeq ?? null),
        at: started ? at : (existing?.at ?? at),
        endedSeq: started ? (existing?.endedSeq ?? null) : seq,
        surface: existing?.surface ?? null,
        ...toldTestRun(existing, event.payload.testRunId, seq),
      };
      return writeRecord(state, 'agentRuns', runId, run, existing === undefined);
    }
    case 'tool.started':
    case 'tool.completed':
    case 'tool.failed':
    case 'tool.denied': {
      // `tool.started` of `run.start` names no test run yet; its `tool.completed` names the new one.
      const kind = event.type === 'tool.started' ? toolSurface(event.payload.tool) : null;
      const runId = event.payload.runId ?? event.agentRunId ?? event.runId;
      if (runId === null) return state;
      const existing = state.agentRuns[runId];
      const told = toldTestRun(existing, event.payload.testRunId, seq);
      if (existing === undefined) {
        // The run's start was not heard (it began before this page did).
        if (event.agentId === null || (kind === null && told.testRunId === null)) return state;
        const run: AgentRunView = {
          runId,
          agentId: event.agentId,
          conversationId: event.sessionId,
          messageId: event.payload.messageId,
          parentRunId: null,
          status: 'running',
          stamp: seq,
          startedSeq: null,
          at: '',
          endedSeq: null,
          surface: kind === null ? null : { kind, seq, at },
          ...told,
        };
        return writeRecord(state, 'agentRuns', runId, run, true);
      }
      const surface =
        kind !== null && (existing.surface === null || existing.surface.seq < seq)
          ? { kind, seq, at }
          : existing.surface;
      if (
        surface === existing.surface &&
        told.testRunId === existing.testRunId &&
        told.testRunSeq === existing.testRunSeq
      ) {
        return state;
      }
      return writeRecord(
        state,
        'agentRuns',
        runId,
        {
          ...existing,
          surface,
          stamp: surface === existing.surface ? existing.stamp : Math.max(existing.stamp, seq),
          ...told,
        },
        false,
      );
    }

    case 'conversation.deleted':
      return dropConversation(state, event.payload.conversationId);

    default:
      // Activity only (see `describeEvent`), or nothing at all: library, settings and provider
      // events, and the old draft types the server never publishes.
      return state;
  }
}

/* -------------------------------------------------------------- records */

/**
 * Which test run an agent run works in, after one more of its events: the newest event that
 * says anything wins (`undefined`: an event recorded before FAZ 5, which says nothing).
 */
function toldTestRun(
  existing: AgentRunView | undefined,
  said: string | null | undefined,
  seq: number,
): Pick<AgentRunView, 'testRunId' | 'testRunSeq'> {
  const known = {
    testRunId: existing?.testRunId ?? null,
    testRunSeq: existing?.testRunSeq ?? NEVER,
  };
  return said === undefined || seq <= known.testRunSeq
    ? known
    : { testRunId: said, testRunSeq: seq };
}

/** The agent run that drives a test run, as the run's own events say it (FAZ 5). */
function driver(run: RunView, agentRunId: string | null | undefined): RunView {
  if (typeof agentRunId !== 'string' || run.agentRunId !== null) return run;
  return { ...run, agentRunId };
}

function emptyRun(runId: string, conversationId: string | null): RunView {
  return {
    runId,
    conversationId,
    state: null,
    pausePending: false,
    result: null,
    stamp: NEVER,
    seq: null,
    at: '',
    createdSeq: null,
    createdAt: null,
    agentRunId: null,
    currentAgentId: null,
    factsStamp: NEVER,
    cases: {},
    steps: {},
    failures: {},
    lastSeq: NEVER,
  };
}

function writeRun(
  state: ViewModelState,
  runId: string,
  conversationId: string | null,
  stamp: number,
  change: (run: RunView) => RunView,
): ViewModelState {
  const existing = state.runs[runId];
  let run = change(existing ?? emptyRun(runId, conversationId));
  if (run.conversationId === null && conversationId !== null) run = { ...run, conversationId };
  if (stamp > run.lastSeq) run = { ...run, lastSeq: stamp };
  if (run === existing) return state;
  const runs = { ...state.runs, [runId]: run };
  // Finished runs go first, the least recently active of them first.
  return {
    ...state,
    runs: existing
      ? runs
      : keepNewest(runs, LIMITS.runs, (r) => (isTerminal(r.state) ? 0 : LIVE) + r.lastSeq),
  };
}

/** Added to the rank of a record that is still alive, so finished ones are pruned first. */
const LIVE = 1e15;

const RANK = {
  agentRuns: (run: AgentRunView) => (run.status === 'running' ? LIVE : 0) + run.stamp,
  questions: (question: QuestionView) => (question.status === 'open' ? LIVE : 0) + question.stamp,
  drafts: (draft: DraftView) => (draft.status === 'draft' ? LIVE : 0) + draft.stamp,
};

function writeRecord<K extends 'agentRuns' | 'questions' | 'drafts'>(
  state: ViewModelState,
  key: K,
  id: string,
  record: ViewModelState[K][string],
  added: boolean,
): ViewModelState {
  const records = { ...state[key], [id]: record } as ViewModelState[K];
  if (!added) return { ...state, [key]: records };
  const rank = RANK[key] as (record: ViewModelState[K][string]) => number;
  return {
    ...state,
    [key]: keepNewest(records as Record<string, ViewModelState[K][string]>, LIMITS[key], rank),
  };
}

const byStamp = (record: { stamp: number }) => record.stamp;
const byIndex = (step: StepView) => step.index;
const byTime = (record: { at: string }) => Date.parse(record.at) || 0;

/** Drops the lowest-ranked records beyond `max`. Which ones go does not depend on arrival order. */
function keepNewest<T>(
  records: Record<string, T>,
  max: number,
  rank: (record: T) => number,
): Record<string, T> {
  const ids = Object.keys(records);
  if (ids.length <= max) return records;
  ids.sort((a, b) => rank(records[b]!) - rank(records[a]!) || (a < b ? -1 : 1));
  const kept: Record<string, T> = {};
  for (const id of ids.slice(0, max)) kept[id] = records[id]!;
  return kept;
}

function touchConversation(
  state: ViewModelState,
  conversationId: string,
  stamp: number,
  userTurn: boolean,
): ViewModelState {
  const existing = state.conversations[conversationId];
  const turnSeq =
    userTurn && stamp > (existing?.turnSeq ?? NEVER) ? stamp : (existing?.turnSeq ?? null);
  const lastSeq = Math.max(existing?.lastSeq ?? NEVER, stamp);
  if (existing !== undefined && existing.turnSeq === turnSeq && existing.lastSeq === lastSeq) {
    return state;
  }
  const conversations = {
    ...state.conversations,
    [conversationId]: { conversationId, turnSeq, lastSeq },
  };
  if (existing !== undefined || Object.keys(conversations).length <= LIMITS.conversations) {
    return { ...state, conversations };
  }
  // The conversation nothing has happened in for the longest goes, with all that is its own.
  let oldest = conversationId;
  for (const view of Object.values(conversations)) {
    if (view.lastSeq < conversations[oldest]!.lastSeq) oldest = view.conversationId;
  }
  return dropConversation({ ...state, conversations }, oldest);
}

function without<T>(records: Record<string, T>, drop: (record: T) => boolean): Record<string, T> {
  let changed = false;
  const kept: Record<string, T> = {};
  for (const [id, record] of Object.entries(records)) {
    if (drop(record)) changed = true;
    else kept[id] = record;
  }
  return changed ? kept : records;
}

function dropConversation(state: ViewModelState, conversationId: string): ViewModelState {
  const mine = (record: { conversationId: string | null }) =>
    record.conversationId === conversationId;
  const bucket = bucketKey.conversation(conversationId);
  const activity = { ...state.activity };
  delete activity[bucket];
  return {
    ...state,
    conversations: without(state.conversations, mine),
    runs: without(state.runs, mine),
    agentRuns: without(state.agentRuns, mine),
    questions: without(state.questions, mine),
    drafts: without(state.drafts, mine),
    activity: bucket in state.activity ? activity : state.activity,
  };
}

function addLine(
  state: ViewModelState,
  bucket: string,
  entry: Parameters<typeof insertEntry>[1],
): ViewModelState {
  const lines = state.activity[bucket];
  const next = insertEntry(lines ?? [], entry);
  if (next === lines) return state;
  const activity = { ...state.activity, [bucket]: next as (typeof entry)[] };
  if (lines !== undefined) return { ...state, activity };
  const keys = Object.keys(activity);
  if (keys.length > LIMITS.buckets) {
    // The bucket whose newest line is the oldest goes.
    let oldest = keys[0]!;
    for (const key of keys) {
      if ((activity[key]!.at(-1)?.sequence ?? 0) < (activity[oldest]!.at(-1)?.sequence ?? 0)) {
        oldest = key;
      }
    }
    delete activity[oldest];
  }
  return { ...state, activity };
}

/* ------------------------------------------------------------ snapshots */

function applySnapshot(
  state: ViewModelState,
  asOf: number,
  snapshot: {
    conversation?: ConversationSnapshot;
    runs?: readonly RunSnapshot[];
    questions?: readonly QuestionSnapshot[];
  },
): ViewModelState {
  let next = state;
  if (snapshot.conversation) next = applyConversation(next, asOf, snapshot.conversation);
  for (const question of snapshot.questions ?? []) next = applyQuestion(next, asOf, question);
  for (const run of snapshot.runs ?? []) next = applyRun(next, asOf, run);
  return next;
}

function applyQuestion(
  state: ViewModelState,
  asOf: number,
  question: QuestionSnapshot,
): ViewModelState {
  const existing = state.questions[question.id];
  const view: QuestionView = {
    questionId: question.id,
    conversationId: question.conversationId,
    messageId: question.messageId,
    testRunId: question.testRunId,
    agentId: question.agentId,
    agentRunId: existing?.agentRunId ?? null,
    // Closed is final, whoever said it first.
    status:
      existing !== undefined && existing.status !== 'open' ? existing.status : question.status,
    stamp: Math.max(existing?.stamp ?? NEVER, asOf),
    seq: existing?.seq ?? null,
    at: existing !== undefined && existing.seq !== null ? existing.at : question.createdAt,
  };
  return writeRecord(state, 'questions', question.id, view, existing === undefined);
}

function applyConversation(
  state: ViewModelState,
  asOf: number,
  snapshot: ConversationSnapshot,
): ViewModelState {
  const { conversationId } = snapshot;
  // The lists are complete: what they no longer hold (and no newer event wrote) is gone.
  const drafts = new Set(snapshot.drafts.map((draft) => draft.id));
  const questions = new Set(snapshot.questions.map((question) => question.id));
  let next: ViewModelState = {
    ...state,
    drafts: without(
      state.drafts,
      (d) => d.conversationId === conversationId && d.stamp <= asOf && !drafts.has(d.draftId),
    ),
    questions: without(
      state.questions,
      (q) => q.conversationId === conversationId && q.stamp <= asOf && !questions.has(q.questionId),
    ),
  };
  for (const draft of snapshot.drafts) {
    const existing = next.drafts[draft.id];
    if (existing !== undefined && existing.stamp > asOf) continue;
    const same =
      existing !== undefined &&
      existing.iteration === draft.iteration &&
      existing.status === draft.status;
    const view: DraftView = {
      draftId: draft.id,
      conversationId: draft.conversationId,
      kind: draft.kind,
      iteration: draft.iteration,
      status: draft.status,
      stamp: asOf,
      seq: same ? existing.seq : null,
      at: same ? existing.at : draft.updatedAt,
    };
    next = writeRecord(next, 'drafts', draft.id, view, existing === undefined);
  }
  for (const question of snapshot.questions) next = applyQuestion(next, asOf, question);
  for (const run of snapshot.agentRuns) {
    const existing = next.agentRuns[run.id];
    const over = existing !== undefined && existing.status !== 'running';
    const status =
      over || (existing !== undefined && existing.stamp > asOf) ? existing.status : run.status;
    const view: AgentRunView = {
      runId: run.id,
      agentId: run.agentId,
      conversationId: run.conversationId,
      messageId: run.messageId,
      parentRunId: run.parentRunId,
      status,
      stamp: Math.max(existing?.stamp ?? NEVER, asOf),
      startedSeq: existing?.startedSeq ?? null,
      at: existing?.at ?? run.startedAt,
      endedSeq: status === 'running' ? null : (existing?.endedSeq ?? asOf),
      surface: existing?.surface ?? null,
      testRunId: existing?.testRunId ?? null,
      testRunSeq: existing?.testRunSeq ?? NEVER,
    };
    next = writeRecord(next, 'agentRuns', run.id, view, existing === undefined);
  }
  return next;
}

function applyRun(state: ViewModelState, asOf: number, snapshot: RunSnapshot): ViewModelState {
  const { run: fresh } = snapshot;
  const at = fresh === undefined ? '' : (fresh.finishedAt ?? fresh.createdAt);
  return writeRun(state, snapshot.runId, fresh?.conversationId ?? null, asOf, (existing) => {
    let run = existing;
    if (fresh !== undefined && asOf >= run.stamp) {
      const same = run.state === fresh.state && run.result === fresh.result;
      run = {
        ...run,
        state: fresh.state,
        pausePending: fresh.pausePending,
        result: fresh.result,
        stamp: asOf,
        seq: same ? run.seq : null,
        at: same ? run.at : at,
      };
    }
    if (fresh !== undefined && asOf >= run.factsStamp) {
      run = {
        ...run,
        agentRunId: fresh.agentRunId,
        currentAgentId: fresh.currentAgentId,
        factsStamp: asOf,
        createdAt: run.createdAt ?? fresh.createdAt,
      };
    }
    if (snapshot.cases) {
      const cases = { ...run.cases };
      for (const item of snapshot.cases) {
        const known = cases[item.id];
        if (known !== undefined && known.stamp > asOf) continue;
        const same =
          known !== undefined && known.state === item.state && known.result === item.result;
        cases[item.id] = {
          caseId: item.id,
          state: item.state,
          result: item.result,
          stamp: asOf,
          seq: same ? known.seq : null,
          at: same ? known.at : (item.finishedAt ?? item.startedAt ?? run.at),
        };
      }
      run = { ...run, cases: keepNewest(cases, LIMITS.casesPerRun, byStamp) };
    }
    if (snapshot.steps) {
      const steps = { ...run.steps };
      for (const item of snapshot.steps) {
        const known = steps[item.id];
        const surface = surfaceOf(item);
        if (known !== undefined && known.stamp > asOf) {
          // A newer event knows the status better; what a step is never changes.
          steps[item.id] = { ...known, surface, agentId: item.agentId };
          continue;
        }
        const same = known !== undefined && known.status === item.status;
        steps[item.id] = {
          stepId: item.id,
          caseId: item.caseId,
          index: item.index,
          status: item.status,
          surface,
          agentId: item.agentId,
          stamp: asOf,
          seq: same ? known.seq : null,
          at: same ? known.at : item.startedAt,
        };
      }
      run = { ...run, steps: keepNewest(steps, LIMITS.stepsPerRun, byIndex) };
    }
    if (snapshot.failures) {
      const failures = { ...run.failures };
      for (const item of snapshot.failures) {
        if (item.status !== 'failed' && item.status !== 'error') continue;
        const known = failures[item.id];
        failures[item.id] = {
          assertionId: item.id,
          caseId: item.caseId,
          status: item.status,
          stepId: item.stepId,
          evidenceId: item.evidenceIds[0] ?? null,
          seq: known?.seq ?? null,
          at: known?.at ?? item.createdAt,
        };
      }
      run = { ...run, failures: keepNewest(failures, LIMITS.failuresPerRun, byTime) };
    }
    return run;
  });
}
