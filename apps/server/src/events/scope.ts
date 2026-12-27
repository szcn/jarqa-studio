import type { ExecutionEventInput } from '@studio/contracts';

/** The envelope ids of one event; what the publisher did not give is read from the payload. */
export interface EventIds {
  sessionId: string | null;
  runId: string | null;
  agentId: string | null;
  stepId: string | null;
  testRunId: string | null;
  agentRunId: string | null;
  caseId: string | null;
  messageId: string | null;
}

const text = (value: unknown): string | null =>
  typeof value === 'string' && value !== '' ? value : null;

/**
 * Fills the envelope ids a view model is partitioned by (`docs/EVENTS.md`). One place, so
 * every publisher gets the same rule and the log's scope columns agree with the envelope:
 *
 * - `testRunId`: `run.*` → `payload.runId`; otherwise `payload.testRunId` (`question.*`,
 *   `tool.*`, `agent.run.*`).
 * - `agentRunId`: `agent.run.*` and `tool.*` → `payload.runId`; `question.asked` → the
 *   envelope's legacy `runId` (the asking agent run); otherwise `payload.agentRunId`.
 * - `caseId`, `messageId`, `stepId`: the payload field of the same name.
 * - `agentId`: for `run.*`, `message.*` and `question.*` the payload's `agentId` when the
 *   publisher gave none (`agent.changed` names a definition, not an actor, and is left alone).
 * - `sessionId`: the payload's `conversationId` when the publisher gave none.
 *
 * An explicit value from the publisher always wins.
 */
export function deriveEventIds(input: ExecutionEventInput): EventIds {
  const payload = input.payload as Record<string, unknown>;
  const type: string = input.type;
  const ofTestRun = type.startsWith('run.');
  const ofAgentRun = type.startsWith('agent.run.') || type.startsWith('tool.');
  const actorInPayload = ofTestRun || type.startsWith('question.') || type.startsWith('message.');

  const testRunId = input.testRunId ?? (ofTestRun ? text(payload.runId) : text(payload.testRunId));
  const agentRunId =
    input.agentRunId ??
    (ofAgentRun
      ? text(payload.runId)
      : type === 'question.asked'
        ? (text(input.runId) ?? text(payload.agentRunId))
        : text(payload.agentRunId));

  return {
    sessionId: input.sessionId ?? text(payload.conversationId),
    runId: input.runId ?? null,
    agentId: input.agentId ?? (actorInPayload ? text(payload.agentId) : null),
    stepId: input.stepId ?? text(payload.stepId),
    testRunId,
    agentRunId,
    caseId: input.caseId ?? text(payload.caseId),
    messageId: input.messageId ?? text(payload.messageId),
  };
}
