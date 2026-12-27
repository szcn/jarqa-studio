import type {
  AgentQuestion,
  AgentRun,
  Assertion,
  DraftKind,
  ExecutionEvent,
  RunState,
  RunStep,
  StepStatus,
  TestCase,
  TestResult,
  TestRun,
  WorkspaceDraft,
} from '@studio/contracts';
import type { ActivityTone } from './types';

/**
 * The view model's state: what the events (and the REST snapshots that repair them) say about
 * every conversation, test run, step and agent. Ids and states only; content stays in the
 * query cache. Plain data, in memory only: a reload starts empty and is rebuilt from REST.
 *
 * Every record carries a `stamp`: the sequence of the event (or the `asOf` of the snapshot)
 * that last wrote it. A write with an older stamp is ignored, so the order events arrive in
 * does not change the result. `seq` is the sequence of the *event* behind the value, null when
 * it is only known from REST.
 */

/** Activity lines kept per bucket (one bucket per conversation); older lines are dropped. */
export const ACTIVITY_LIMIT = 500;

export const LIMITS = {
  runs: 60,
  casesPerRun: 200,
  stepsPerRun: 64,
  failuresPerRun: 100,
  agentRuns: 200,
  questions: 200,
  drafts: 200,
  conversations: 60,
  buckets: 60,
  holes: 32,
  gapMarks: 20,
} as const;

/** What a step drives: the browser, the HTTP client, or neither (a control or check step). */
export type StepSurface = 'ui' | 'api' | 'other';

export interface StepView {
  stepId: string;
  caseId: string | null;
  index: number;
  status: StepStatus;
  /**
   * What the step drives: from the event (`kind`/`tool`, FAZ 5) or from REST (`RunStep`). Null
   * only for an event recorded before FAZ 5, until a snapshot tells.
   */
  surface: StepSurface | null;
  /** From the event (`agentId`, FAZ 5) or from REST. */
  agentId: string | null;
  stamp: number;
  seq: number | null;
  at: string;
}

export interface CaseView {
  caseId: string;
  state: TestCase['state'];
  result: TestResult | null;
  stamp: number;
  seq: number | null;
  at: string;
}

/** A failed (or errored) assertion. An assertion is written once and never changes. */
export interface FailureView {
  assertionId: string;
  caseId: string;
  status: 'failed' | 'error';
  /** From the event (`stepId`, FAZ 5) or from REST. */
  stepId: string | null;
  /** From REST: the first piece of evidence of the assertion. */
  evidenceId: string | null;
  seq: number | null;
  at: string;
}

export interface RunView {
  runId: string;
  conversationId: string | null;
  /** Null while only steps or tests of the run were heard of. */
  state: RunState | null;
  pausePending: boolean;
  result: TestResult | null;
  /** Stamp, source sequence and time of `state`. */
  stamp: number;
  seq: number | null;
  at: string;
  /** `run.created`. */
  createdSeq: number | null;
  createdAt: string | null;
  /**
   * The root agent run that drives the run (`run.created` / `run.state` carry it since FAZ 5;
   * else REST), and from REST the agent calling tools now.
   */
  agentRunId: string | null;
  currentAgentId: string | null;
  factsStamp: number;
  cases: Record<string, CaseView>;
  /** The newest `LIMITS.stepsPerRun` steps by index. */
  steps: Record<string, StepView>;
  failures: Record<string, FailureView>;
  /** Highest stamp that touched the run: what "least recently active" means when pruning. */
  lastSeq: number;
}

export type AgentRunStatus = AgentRun['status'];

export interface AgentRunView {
  runId: string;
  agentId: string;
  conversationId: string | null;
  messageId: string | null;
  parentRunId: string | null;
  status: AgentRunStatus;
  stamp: number;
  /** `agent.run.started`. */
  startedSeq: number | null;
  at: string;
  /** Sequence (or snapshot stamp) at which the run was known to be over. */
  endedSeq: number | null;
  /** The newest browser or HTTP tool call of the run (`tool.started`). */
  surface: { kind: 'ui' | 'api'; seq: number; at: string } | null;
  /**
   * The test run the agent run works in, as the newest of its own events said (`testRunId` of
   * `agent.run.*` and `tool.*`, FAZ 5). Null: outside a test run, or not told (older events).
   * `testRunSeq` is the sequence of the event that said it (-1: none did).
   */
  testRunId: string | null;
  testRunSeq: number;
}

export interface QuestionView {
  questionId: string;
  conversationId: string;
  /** Null when only the closing of the question was heard of. */
  messageId: string | null;
  /** The test run the question holds up; null for a question outside a run. */
  testRunId: string | null;
  agentId: string | null;
  /** The agent run that asked (the envelope's `runId`); null when only REST told. */
  agentRunId: string | null;
  /** `answered` and `dismissed` are final: nothing reopens a closed question. */
  status: AgentQuestion['status'];
  stamp: number;
  /** `question.asked`. */
  seq: number | null;
  at: string;
}

export interface DraftView {
  draftId: string;
  conversationId: string;
  kind: DraftKind;
  iteration: number;
  status: WorkspaceDraft['status'];
  stamp: number;
  seq: number | null;
  at: string;
}

export interface ConversationView {
  conversationId: string;
  /** Sequence of the newest user message: where the current turn began. */
  turnSeq: number | null;
  lastSeq: number;
}

/** An activity line as it is stored: with what is needed to order and to filter it. */
export interface ActivityEntry {
  /** Event id. */
  id: string;
  sequence: number;
  at: string;
  agentId: string | null;
  /** The agent run the event came from (`tool.*`, `agent.run.*`, `question.asked`). */
  agentRunId: string | null;
  /**
   * The test run the event itself names (the envelope's `testRunId`, or the payload of a
   * `run.*` event); null when it names none (see `testRunOf`).
   */
  runId: string | null;
  text: string;
  tone: ActivityTone;
  type: string;
  raw: unknown;
}

/** A range of sequence numbers nobody delivered (inclusive). `at`: the event that revealed it. */
export interface SequenceHole {
  from: number;
  to: number;
  at: string;
}

export interface ViewModelState {
  /** Lowest and highest sequence seen. */
  minSequence: number | null;
  maxSequence: number | null;
  /** Missing ranges between them, ascending. Non-empty means "eşitleme gerekli". */
  holes: SequenceHole[];
  /** Set when the holes could not all be tracked, or when a sync was asked for from outside. */
  resync: boolean;
  /** Where events were lost for good (a hole closed by a sync): shown as a line in the activity. */
  gapMarks: Array<{ after: number; at: string }>;
  conversations: Record<string, ConversationView>;
  runs: Record<string, RunView>;
  agentRuns: Record<string, AgentRunView>;
  questions: Record<string, QuestionView>;
  drafts: Record<string, DraftView>;
  /** Bucket key (`bucketKey`) → lines, ascending by sequence, at most `ACTIVITY_LIMIT`. */
  activity: Record<string, ActivityEntry[]>;
}

export const initialViewModelState: ViewModelState = {
  minSequence: null,
  maxSequence: null,
  holes: [],
  resync: false,
  gapMarks: [],
  conversations: {},
  runs: {},
  agentRuns: {},
  questions: {},
  drafts: {},
  activity: {},
};

/** True when events were missed and the scopes on screen must be read again from REST. */
export const syncNeeded = (state: ViewModelState): boolean =>
  state.resync || state.holes.length > 0;

/* ---- REST snapshots: the fields the view model reads, straight from the contract types ---- */

export interface RunSnapshot {
  runId: string;
  /** Absent when only steps or failures were read. */
  run?: Pick<
    TestRun,
    | 'id'
    | 'conversationId'
    | 'state'
    | 'pausePending'
    | 'result'
    | 'agentRunId'
    | 'currentAgentId'
    | 'createdAt'
    | 'finishedAt'
  >;
  cases?: ReadonlyArray<Pick<TestCase, 'id' | 'state' | 'result' | 'startedAt' | 'finishedAt'>>;
  /** All steps of the run, or its newest ones. */
  steps?: ReadonlyArray<
    Pick<RunStep, 'id' | 'caseId' | 'index' | 'kind' | 'tool' | 'agentId' | 'status' | 'startedAt'>
  >;
  /** Assertions with status `failed` or `error`. */
  failures?: ReadonlyArray<
    Pick<Assertion, 'id' | 'caseId' | 'stepId' | 'status' | 'evidenceIds' | 'createdAt'>
  >;
}

export type QuestionSnapshot = Pick<
  AgentQuestion,
  'id' | 'conversationId' | 'messageId' | 'agentId' | 'status' | 'testRunId' | 'createdAt'
>;

export interface ConversationSnapshot {
  conversationId: string;
  /** Every draft, question and agent run of the conversation (`GET …/workspace`). */
  drafts: ReadonlyArray<
    Pick<WorkspaceDraft, 'id' | 'conversationId' | 'kind' | 'iteration' | 'status' | 'updatedAt'>
  >;
  questions: ReadonlyArray<QuestionSnapshot>;
  agentRuns: ReadonlyArray<
    Pick<
      AgentRun,
      | 'id'
      | 'agentId'
      | 'conversationId'
      | 'messageId'
      | 'parentRunId'
      | 'status'
      | 'startedAt'
      | 'finishedAt'
    >
  >;
}

export interface ViewSnapshot {
  conversation?: ConversationSnapshot;
  runs?: readonly RunSnapshot[];
  /** Single questions read on their own (the open question of a run outside a conversation). */
  questions?: readonly QuestionSnapshot[];
}

export type ViewAction =
  | { type: 'event'; event: ExecutionEvent }
  | { type: 'events'; events: readonly ExecutionEvent[] }
  /** An event this client cannot read (a newer server's) took this sequence: not a hole. */
  | { type: 'sequence'; sequence: number; at: string }
  /**
   * What REST said. `asOf`: the highest sequence seen when the read began (null: none yet).
   * An event newer than that wins over the snapshot; everything else the snapshot replaces.
   */
  | { type: 'snapshot'; asOf: number | null; snapshot: ViewSnapshot }
  /**
   * Events of one scope read back from the persisted log (`GET /api/event-log`): a reload, or
   * a gap. They are folded in like live events (same records, same activity lines; an event
   * already taken in changes nothing) but are not the stream: sequences of other scopes are
   * rightly absent from a scoped page, so nothing here opens a hole or moves the stream's range.
   */
  | { type: 'replay'; events: readonly ExecutionEvent[] }
  /**
   * The scopes on screen were read again: holes up to `upTo` are settled. `recovered`: their
   * events were read back from the log, so nothing was lost and the activity carries no gap mark.
   */
  | { type: 'synced'; upTo: number | null; recovered?: boolean }
  /** The stream could not be resumed (or a server restarted): REST must be read again. */
  | { type: 'sync.requested' }
  | { type: 'reset' };

/* ---- Shared helpers ---- */

export const bucketKey = {
  conversation: (id: string) => `c:${id}`,
  run: (id: string) => `r:${id}`,
};

export function surfaceOf(step: Pick<RunStep, 'kind' | 'tool'>): StepSurface {
  if (step.kind === 'browser' || step.tool.startsWith('browser.')) return 'ui';
  if (step.kind === 'http' || step.tool.startsWith('http.')) return 'api';
  return 'other';
}

export function toolSurface(tool: string): 'ui' | 'api' | null {
  if (tool.startsWith('browser.')) return 'ui';
  if (tool.startsWith('http.')) return 'api';
  return null;
}

const TERMINAL: ReadonlySet<RunState> = new Set(['completed', 'cancelled', 'failed', 'error']);
export const isTerminal = (state: RunState | null): boolean =>
  state !== null && TERMINAL.has(state);

/**
 * The test run an agent run works in: what the newest of its own events said (`testRunId` of
 * `agent.run.*` and `tool.*`). Nothing is guessed from "the only live run" or from a parent
 * (that is wrong for a delegated run). While its events name none, the one test run that names
 * it as its driver (`run.created`, `TestRun.agentRunId`) is taken: a live one (the agent run
 * has just started it), or any one when the agent run's events said nothing at all (known
 * from REST alone, or recorded before FAZ 5). Null when none or several do.
 */
export function testRunOf(state: ViewModelState, agentRunId: string): string | null {
  const agentRun = state.agentRuns[agentRunId];
  if (agentRun !== undefined && agentRun.testRunId !== null) return agentRun.testRunId;
  const silent = agentRun === undefined || agentRun.testRunSeq < 0;
  let named: string | null = null;
  for (const run of Object.values(state.runs)) {
    if (run.agentRunId !== agentRunId) continue;
    if (!silent && isTerminal(run.state)) continue;
    if (named !== null) return null;
    named = run.runId;
  }
  return named;
}
