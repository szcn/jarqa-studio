import type { ConversationJiraContext, JiraRegressionCandidate } from '@studio/contracts';

/** How many candidates are listed before "show all". The server sends at most 50. */
export const REGRESSION_SHOWN = 5;

/**
 * The candidates a conversation's Jira context already carries for `issueKey`: its list is of
 * the FOCUS issue, so it answers only when the focus is that issue (and that connection, when
 * one is named). `null`: the context says nothing about this issue; ask the server.
 */
export function candidatesOfContext(
  context: Pick<ConversationJiraContext, 'focus' | 'regressionCandidates'> | null | undefined,
  issueKey: string,
  connectionId?: string | null,
): JiraRegressionCandidate[] | null {
  const focus = context?.focus;
  if (!context || !focus || focus.issueKey !== issueKey) return null;
  if (connectionId !== null && connectionId !== undefined && focus.connectionId !== connectionId)
    return null;
  return context.regressionCandidates;
}

/** The issue's own runs first, then the linked issues'; newest first within each. */
export function orderedCandidates(
  items: readonly JiraRegressionCandidate[],
): JiraRegressionCandidate[] {
  return [...items].sort(
    (a, b) =>
      Number(a.relation !== 'same_issue') - Number(b.relation !== 'same_issue') ||
      b.finishedAt.localeCompare(a.finishedAt) ||
      a.runId.localeCompare(b.runId),
  );
}
