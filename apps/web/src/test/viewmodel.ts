import { ExecutionEvent, type ExecutionEventInput } from '@studio/contracts';
import { reduceViewModel } from '../viewmodel/reducer';
import { initialViewModelState, type ViewModelState } from '../viewmodel/state';

const T0 = Date.parse('2026-12-19T10:00:00.000Z');

/**
 * Test fixtures only: a contract-valid event with the sequence the test gives it. Id and time
 * follow from the sequence, as on the server (one id, one sequence, one event).
 */
export function viewEvent(sequence: number, input: ExecutionEventInput): ExecutionEvent {
  return ExecutionEvent.parse({
    v: 1,
    id: `ev-${sequence}`,
    timestamp: new Date(T0 + sequence * 1000).toISOString(),
    sequence,
    sessionId: null,
    runId: null,
    agentId: null,
    stepId: null,
    ...envelopeIds(input),
    ...input,
  });
}

/**
 * The FAZ 5 envelope ids, derived from the payload the way the server's event bus does
 * (`apps/server/src/events/scope.ts`): `testRunId`, `agentRunId`, `caseId`, `messageId`.
 */
function envelopeIds(input: ExecutionEventInput) {
  const payload = input.payload as Record<string, unknown>;
  const text = (value: unknown) => (typeof value === 'string' && value !== '' ? value : null);
  const type: string = input.type;
  const ofAgentRun = type.startsWith('agent.run.') || type.startsWith('tool.');
  return {
    testRunId: type.startsWith('run.') ? text(payload.runId) : text(payload.testRunId),
    agentRunId: ofAgentRun
      ? text(payload.runId)
      : type === 'question.asked'
        ? (text(input.runId) ?? text(payload.agentRunId))
        : text(payload.agentRunId),
    caseId: text(payload.caseId),
    messageId: text(payload.messageId),
  };
}

/** Gives the inputs consecutive sequences, starting at `from`. */
export function viewEvents(from: number, inputs: readonly ExecutionEventInput[]): ExecutionEvent[] {
  return inputs.map((input, index) => viewEvent(from + index, input));
}

export function replay(
  events: readonly ExecutionEvent[],
  state: ViewModelState = initialViewModelState,
): ViewModelState {
  return reduceViewModel(state, { type: 'events', events });
}

export interface RunScript {
  conversationId?: string;
  runId?: string;
  agentRunId?: string;
  agentId?: string;
  /** Steps of the one test; even steps drive the browser, odd ones HTTP. */
  steps?: number;
  /** The step (1-based) whose assertion fails; 0 for none. */
  failAt?: number;
  /** Ends the run (`completed`, result from the assertions). */
  finish?: boolean;
  /**
   * Events as a server before FAZ 5 recorded them: no `testRunId` on `tool.*` and
   * `agent.run.*`, no `kind`/`tool`/`agentId` on steps, no `stepId` on assertions.
   */
  legacy?: boolean;
}

/**
 * The events of one agent-driven test run in a conversation, as the server publishes them:
 * the agent run starts, the run is created and goes through its states, one test with
 * `steps` steps (a tool call, the step, an assertion, evidence), and optionally the end.
 */
export function runScript(script: RunScript = {}): ExecutionEventInput[] {
  const conversationId = script.conversationId ?? 'c1';
  const runId = script.runId ?? 'run-1';
  const agentRunId = script.agentRunId ?? `agent-${runId}`;
  const agentId = script.agentId ?? 'ornek-ui-ajani';
  const steps = script.steps ?? 4;
  const failAt = script.failAt ?? 0;
  const caseId = `${runId}-case-1`;
  const session = { sessionId: conversationId };
  const agentRef = {
    runId: agentRunId,
    agentId,
    conversationId,
    messageId: `${runId}-m1`,
    parentRunId: null,
  };
  const legacy = script.legacy === true;
  /** The test run an agent-run event names (FAZ 5); nothing in a legacy stream. */
  const inRun = legacy ? {} : { testRunId: runId };
  const state = (
    value: 'planning' | 'preparing' | 'running' | 'completed',
    result: 'passed' | 'failed' | null = null,
  ): ExecutionEventInput => ({
    type: 'run.state',
    ...session,
    runId,
    payload: {
      runId,
      conversationId,
      state: value,
      pausePending: false,
      result,
      ...(legacy ? {} : { agentRunId }),
    },
  });
  const out: ExecutionEventInput[] = [
    // The agent run starts before its test run exists: its start names no test run.
    {
      type: 'agent.run.started',
      ...session,
      runId: agentRunId,
      agentId,
      payload: legacy ? agentRef : { ...agentRef, testRunId: null },
    },
    {
      type: 'run.created',
      ...session,
      runId,
      payload: { runId, conversationId, ...(legacy ? {} : { agentRunId }) },
    },
    state('planning'),
    state('preparing'),
    state('running'),
    {
      type: 'run.case.updated',
      ...session,
      runId,
      payload: { runId, caseId, state: 'running', result: null },
    },
  ];
  for (let index = 0; index < steps; index += 1) {
    const stepId = `${runId}-step-${index + 1}`;
    const toolUseId = `${runId}-tool-${index + 1}`;
    const tool = index % 2 === 0 ? 'browser.act' : 'http.request';
    const toolRef = {
      conversationId,
      messageId: `${runId}-m1`,
      runId: agentRunId,
      toolUseId,
      tool,
      ...inRun,
    };
    const step = (status: 'running' | 'succeeded'): ExecutionEventInput => ({
      type: 'run.step.updated',
      ...session,
      runId,
      stepId,
      payload: {
        runId,
        stepId,
        caseId,
        index,
        status,
        ...(legacy
          ? {}
          : { agentId, kind: index % 2 === 0 ? ('browser' as const) : ('http' as const), tool }),
      },
    });
    out.push(
      {
        type: 'tool.started',
        ...session,
        runId: agentRunId,
        agentId,
        payload: { ...toolRef, summary: 'adım' },
      },
      step('running'),
      {
        type: 'run.assertion.recorded',
        ...session,
        runId,
        payload: {
          runId,
          caseId,
          assertionId: `${runId}-as-${index + 1}`,
          status: failAt === index + 1 ? 'failed' : 'passed',
          ...(legacy ? {} : { stepId }),
        },
      },
      {
        type: 'run.evidence.added',
        ...session,
        runId,
        payload: {
          runId,
          evidenceId: `${runId}-ev-${index + 1}`,
          type: index % 2 === 0 ? 'screenshot' : 'http_exchange',
          ...(legacy ? {} : { caseId, stepId, agentId }),
        },
      },
      step('succeeded'),
      { type: 'tool.completed', ...session, runId: agentRunId, agentId, payload: toolRef },
    );
  }
  if (script.finish) {
    const result = failAt > 0 ? 'failed' : 'passed';
    out.push(
      {
        type: 'run.case.updated',
        ...session,
        runId,
        payload: { runId, caseId, state: 'finished', result },
      },
      state('completed', result),
      {
        type: 'agent.run.completed',
        ...session,
        runId: agentRunId,
        agentId,
        payload: { ...agentRef, ...inRun },
      },
    );
  }
  return out;
}

/** A deterministic shuffle (mulberry32), so a failing order can be reproduced by its seed. */
export function shuffled<T>(items: readonly T[], seed: number): T[] {
  let a = seed >>> 0;
  const random = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const out = [...items];
  for (let index = out.length - 1; index > 0; index -= 1) {
    const other = Math.floor(random() * (index + 1));
    [out[index], out[other]] = [out[other]!, out[index]!];
  }
  return out;
}
