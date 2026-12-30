import type { ExecutionEvent } from '@studio/contracts';
import { t, type MessageKey } from '../i18n';
import { ACTIVITY_LIMIT, bucketKey, type ActivityEntry, type ViewModelState } from './state';
import type { ActivityLine, ActivityTone, ViewScope } from './types';

/**
 * Turns the events a user can make sense of into one short Turkish sentence each. Pure: the
 * text comes from the event alone (ids and states; an event carries no content), never from
 * the clock or from other state, so replaying an event gives the same line.
 */

interface Sentence {
  text: string;
  tone: ActivityTone;
}

const line = (key: MessageKey, tone: ActivityTone, params?: Record<string, string | number>) => ({
  text: t(key, params),
  tone,
});

const TOOL_KEY: Record<string, MessageKey> = {
  'browser.open': 'activity.tool.browser_open',
  'browser.act': 'activity.tool.browser_act',
  'browser.observe': 'activity.tool.browser_observe',
  'browser.assert': 'activity.tool.browser_assert',
  'browser.screenshot': 'activity.tool.browser_screenshot',
  'browser.close': 'activity.tool.browser_close',
  'http.request': 'activity.tool.http_request',
  'http.openapi': 'activity.tool.http_openapi',
  'test.verify': 'activity.tool.test_verify',
  'test.compare': 'activity.tool.test_compare',
  'test.judgement': 'activity.tool.test_judgement',
  'run.start': 'activity.tool.run_start',
  'run.case': 'activity.tool.run_case',
  'run.finish': 'activity.tool.run_finish',
  'skill.list': 'activity.tool.skill_list',
  'skill.read': 'activity.tool.skill_read',
  'skill.draft': 'activity.tool.skill_draft',
  'skill.save': 'activity.tool.skill_save',
  'agent.list': 'activity.tool.agent_list',
  'agent.read': 'activity.tool.agent_read',
  'agent.draft': 'activity.tool.agent_draft',
  'agent.save': 'activity.tool.agent_save',
  'agent.run': 'activity.tool.agent_run',
  'plan.submit': 'activity.tool.plan_submit',
  'user.ask': 'activity.tool.user_ask',
  'conversation.handoff': 'activity.tool.conversation_handoff',
};

const RESULT_TONE: Record<string, ActivityTone> = {
  passed: 'success',
  failed: 'danger',
  error: 'danger',
  blocked: 'warning',
  inconclusive: 'warning',
  skipped: 'neutral',
  cancelled: 'neutral',
};

const RUN_STATE_TONE: Record<string, ActivityTone> = {
  waiting_for_input: 'warning',
  paused: 'warning',
  cancelled: 'neutral',
  failed: 'danger',
  error: 'danger',
};

const ASSERTION_TONE: Record<string, ActivityTone> = {
  passed: 'success',
  failed: 'danger',
  inconclusive: 'warning',
  error: 'danger',
};

/** The sentence for an event, or null for an event that is not worth a line. */
export function describeEvent(event: ExecutionEvent): Sentence | null {
  switch (event.type) {
    case 'agent.run.started':
      return line(
        event.payload.parentRunId === null
          ? 'activity.agentRun.started'
          : 'activity.agentRun.delegated',
        'ai',
      );
    case 'agent.run.completed':
      return line('activity.agentRun.completed', 'success');
    case 'agent.run.failed':
      return line('activity.agentRun.failed', 'danger');
    case 'agent.run.cancelled':
      return event.payload.reason === 'user'
        ? line('activity.agentRun.cancelledUser', 'neutral')
        : line('activity.agentRun.cancelledShutdown', 'warning');

    case 'tool.started': {
      const key = TOOL_KEY[event.payload.tool];
      return key === undefined
        ? line('activity.tool.other', 'ai', { tool: event.payload.tool })
        : line(key, 'ai');
    }
    case 'tool.failed':
      return line('activity.tool.failed', 'danger', { tool: event.payload.tool });
    case 'tool.denied':
      return line('activity.tool.denied', 'warning', { tool: event.payload.tool });

    case 'run.created':
      return line('activity.run.created', 'info');
    case 'run.state': {
      const { state, result, pausePending } = event.payload;
      if (state === 'completed' && result !== null) {
        // K-390: a run the agent closed as partial, with a pass and nothing failed, has its name.
        return line('activity.run.finished', RESULT_TONE[result] ?? 'neutral', {
          result: t(
            event.payload.partialPass === true
              ? 'activity.result.partialPass'
              : `activity.result.${result}`,
          ),
        });
      }
      if (pausePending && state === 'running') return line('activity.run.pausePending', 'warning');
      return line(`activity.run.state.${state}`, RUN_STATE_TONE[state] ?? 'info');
    }
    case 'run.case.updated': {
      const { state, result } = event.payload;
      if (state === 'running') return line('activity.case.running', 'info');
      if (state !== 'finished') return null;
      return result === null
        ? line('activity.case.finishedOpen', 'neutral')
        : line('activity.case.finished', RESULT_TONE[result] ?? 'neutral', {
            result: t(`activity.result.${result}`),
          });
    }
    case 'run.step.updated': {
      const { status, index } = event.payload;
      // A step that went well says nothing more than the tool line before it.
      if (status === 'succeeded') return null;
      return line(
        `activity.step.${status}`,
        status === 'failed' ? 'danger' : status === 'cancelled' ? 'warning' : 'neutral',
        { n: index + 1 },
      );
    }
    case 'run.assertion.recorded':
      return line(
        `activity.assertion.${event.payload.status}`,
        ASSERTION_TONE[event.payload.status] ?? 'neutral',
      );
    case 'run.evidence.added':
      return line('activity.evidence.added', 'neutral', {
        type: t(`activity.evidence.type.${event.payload.type}`),
      });
    case 'run.instruction':
      return line(
        `activity.instruction.${event.payload.status}`,
        event.payload.status === 'expired' ? 'warning' : 'info',
      );

    case 'question.asked':
      return line('activity.question.asked', 'warning');
    case 'question.answered':
      return event.payload.status === 'answered'
        ? line('activity.question.answered', 'success')
        : line('activity.question.dismissed', 'neutral');

    case 'workspace.draft.updated': {
      const { kind, status, iteration } = event.payload;
      const what = t(`activity.draft.kind.${kind}`);
      if (status === 'saved') return line('activity.draft.saved', 'success', { what });
      if (status === 'discarded') return line('activity.draft.discarded', 'neutral', { what });
      return line(iteration <= 1 ? 'activity.draft.created' : 'activity.draft.updated', 'ai', {
        what,
      });
    }
    case 'conversation.handoff':
      return event.payload.toAgentId === null
        ? line('activity.handoff.back', 'info')
        : line('activity.handoff.to', 'info', { agent: event.payload.toAgentId });

    case 'message.started':
      return line('activity.message.started', 'ai');
    case 'message.failed':
      return line('activity.message.failed', 'danger');
    case 'message.cancelled':
      return line('activity.message.cancelled', 'neutral');
    case 'session.resumed':
      return event.payload.mode === 'reconstructed'
        ? line('activity.session.reconstructed', 'info')
        : null;

    default:
      // Everything else changes no agent's visible work: library and settings changes, user
      // messages, tool completions, and the old draft types the server never publishes.
      return null;
  }
}

/**
 * The test run an event itself names: the envelope's `testRunId` (FAZ 5: every event of a run,
 * tool calls and agent runs included), else the payload of a `run.*` event or of a question.
 */
function namedTestRun(event: ExecutionEvent): string | null {
  if (event.testRunId !== null) return event.testRunId;
  switch (event.type) {
    case 'run.created':
    case 'run.state':
    case 'run.case.updated':
    case 'run.step.updated':
    case 'run.assertion.recorded':
    case 'run.evidence.added':
    case 'run.instruction':
      return event.payload.runId;
    case 'question.asked':
    case 'question.answered':
      return event.payload.testRunId;
    case 'agent.run.started':
    case 'agent.run.completed':
    case 'agent.run.failed':
    case 'agent.run.cancelled':
    case 'tool.started':
    case 'tool.completed':
    case 'tool.failed':
    case 'tool.denied':
      return event.payload.testRunId ?? null;
    default:
      return null;
  }
}

/** The agent run an event came from: the envelope's `agentRunId`, else the older fields. */
function agentRunOf(event: ExecutionEvent): string | null {
  if (event.agentRunId !== null) return event.agentRunId;
  switch (event.type) {
    case 'agent.run.started':
    case 'agent.run.completed':
    case 'agent.run.failed':
    case 'agent.run.cancelled':
      return event.payload.runId;
    case 'tool.started':
    case 'tool.completed':
    case 'tool.failed':
    case 'tool.denied':
      return event.payload.runId ?? event.runId;
    case 'question.asked':
      return event.runId;
    default:
      return null;
  }
}

/** The stored line of an event and the bucket it belongs to; null when it gets no line. */
export function activityEntry(
  event: ExecutionEvent,
): { bucket: string; entry: ActivityEntry } | null {
  const known = event;
  const sentence = describeEvent(known);
  if (sentence === null) return null;
  const runId = namedTestRun(known);
  // A conversation's bucket holds everything said in it. A test run outside any conversation
  // has its own. An agent run outside a conversation (the agent page) is in no workspace.
  const bucket =
    event.sessionId !== null
      ? bucketKey.conversation(event.sessionId)
      : runId !== null
        ? bucketKey.run(runId)
        : null;
  if (bucket === null) return null;
  return {
    bucket,
    entry: {
      id: event.id,
      sequence: event.sequence,
      at: event.timestamp,
      agentId: event.agentId ?? agentIdOf(known),
      agentRunId: agentRunOf(known),
      runId,
      text: sentence.text,
      tone: sentence.tone,
      type: event.type,
      raw: boundedRaw(event),
    },
  };
}

/** The most of an event's JSON an activity line keeps for its raw detail (characters). */
export const RAW_EVENT_MAX = 4096;

/**
 * The event as the line's raw detail, bounded: 60 buckets of 500 lines must not hold 30 000
 * whole events (summaries, messages and tool inputs can be long). A small event is kept as it
 * is; a larger one as its ids and the beginning of its JSON.
 */
export function boundedRaw(event: ExecutionEvent): unknown {
  const json = JSON.stringify(event);
  if (json.length <= RAW_EVENT_MAX) return event;
  return {
    id: event.id,
    type: event.type,
    sequence: event.sequence,
    timestamp: event.timestamp,
    truncated: json.length,
    json: json.slice(0, RAW_EVENT_MAX),
  };
}

function agentIdOf(event: ExecutionEvent): string | null {
  return 'agentId' in event.payload && typeof event.payload.agentId === 'string'
    ? event.payload.agentId
    : null;
}

/**
 * Puts `entry` where its sequence says, keeping at most `limit` lines (the oldest go). Returns
 * the same array when nothing changes: the line is already there, or it is older than a full
 * window. The result is the same whatever order the entries arrive in.
 */
export function insertEntry(
  lines: readonly ActivityEntry[],
  entry: ActivityEntry,
  limit = ACTIVITY_LIMIT,
): readonly ActivityEntry[] {
  const last = lines.at(-1);
  if (last === undefined || entry.sequence > last.sequence) {
    return lines.length < limit
      ? [...lines, entry]
      : [...lines.slice(lines.length - limit + 1), entry];
  }
  let low = 0;
  let high = lines.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (lines[middle]!.sequence < entry.sequence) low = middle + 1;
    else high = middle;
  }
  if (lines[low]?.sequence === entry.sequence) return lines;
  if (low === 0 && lines.length >= limit) return lines;
  const next = [...lines.slice(0, low), entry, ...lines.slice(low)];
  return next.length > limit ? next.slice(next.length - limit) : next;
}

/* ---- Reading ---- */

/** Lines `useActivity` returns when none is asked for. */
export const DEFAULT_ACTIVITY_LINES = 200;

const NO_ENTRIES: readonly ActivityEntry[] = [];
/** Id prefix of the line that marks lost events; no event id starts with it. */
export const GAP_ID = 'gap:';

function bucketOf(state: ViewModelState, scope: ViewScope): readonly ActivityEntry[] {
  if (scope.conversationId !== null) {
    return state.activity[bucketKey.conversation(scope.conversationId)] ?? NO_ENTRIES;
  }
  const runId = scope.runId ?? null;
  if (runId === null) return NO_ENTRIES;
  // A run addressed alone (the run page): its lines are in its conversation's bucket.
  const conversationId = state.runs[runId]?.conversationId ?? null;
  return (
    state.activity[
      conversationId === null ? bucketKey.run(runId) : bucketKey.conversation(conversationId)
    ] ?? NO_ENTRIES
  );
}

/**
 * The newest `limit` lines of the scope, oldest first.
 * - `runId`: only lines of that test run, as the event itself named it (`testRunId`). A line
 *   whose event named no test run is in no run's list: nothing is guessed.
 * - `agentId`: only that agent's lines, and, when a run is given too, the run's own lines
 *   that name no agent (`run.*` events do not say which agent caused them).
 * A repeated `run.state` sentence is shown once. Where events were lost for good, one line
 * says so (`activity.gap`).
 */
export function selectActivity(
  state: ViewModelState,
  scope: ViewScope,
  limit = DEFAULT_ACTIVITY_LINES,
): ActivityLine[] {
  const entries = bucketOf(state, scope);
  if (entries.length === 0 || limit <= 0) return [];
  const runId = scope.runId ?? null;
  const agentId = scope.agentId ?? null;
  const out: ActivityLine[] = [];
  const marks = state.gapMarks;
  let mark = marks.length - 1;
  let previous: ActivityEntry | undefined;
  // Newest first, so the walk can stop at `limit`; reversed at the end.
  for (let index = entries.length - 1; index >= 0 && out.length < limit; index -= 1) {
    const entry = entries[index]!;
    // The test run the event itself named; nothing is guessed for an event that named none.
    const lineRun = entry.runId;
    if (runId !== null && lineRun !== runId) continue;
    if (agentId !== null && entry.agentId !== agentId) {
      if (entry.agentId !== null || runId === null) continue;
    }
    while (mark >= 0 && marks[mark]!.after >= entry.sequence) {
      // Events were lost between this line and the newer one already taken.
      if (out.length > 0 && !out.at(-1)!.id.startsWith(GAP_ID)) {
        out.push({
          id: `${GAP_ID}${marks[mark]!.after}`,
          at: marks[mark]!.at,
          agentId: null,
          runId: null,
          text: t('activity.gap'),
          tone: 'warning',
        });
      }
      mark -= 1;
    }
    if (out.length >= limit) break;
    if (
      previous !== undefined &&
      previous.type === 'run.state' &&
      entry.type === 'run.state' &&
      previous.text === entry.text &&
      previous.runId === entry.runId &&
      out.at(-1)?.id === previous.id
    ) {
      // The older of two equal sentences stays: replace the newer one already taken.
      out.pop();
    }
    out.push({
      id: entry.id,
      at: entry.at,
      agentId: entry.agentId,
      runId: lineRun,
      text: entry.text,
      tone: entry.tone,
      raw: entry.raw,
    });
    previous = entry;
  }
  return out.reverse();
}
