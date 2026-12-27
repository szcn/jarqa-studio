import { useEffect, useMemo } from 'react';
import { useConversationJira } from '../../api/jiraQueries';
import { connectionMonitor } from '../../connection/monitor';
import { JiraAttemptCard, JiraFocusChange, JiraReadCard } from './JiraCard';
import { JiraQuestionsNotice } from './JiraQuestions';
import {
  EMPTY_CONVERSATION,
  ensureJiraChatSync,
  jiraThread,
  useJiraChat,
  type JiraThreadEntry,
} from './store';

export interface JiraThreadState {
  /** Oldest first (`jiraThread`). */
  entries: JiraThreadEntry[];
  /** The read that is the conversation's focus issue, if any. */
  focusReadId: string | null;
}

/**
 * The Jira side of a conversation: the issue reads (the user's own from the composer, and the
 * answering agent's), a read that failed and why, and every change of the focus issue. What is
 * true after a reload — which issue is the focus, its read, what it replaced — comes from the
 * server (`GET /api/conversations/:id/jira`); the rest is what happened while the page was open.
 * The message list places each entry among the messages by its time (`jiraAnchors`).
 */
export function useJiraThread(conversationId: string | null): JiraThreadState {
  useEffect(() => ensureJiraChatSync(connectionMonitor), []);
  const state = useJiraChat((store) =>
    conversationId === null
      ? EMPTY_CONVERSATION
      : (store.conversations[conversationId] ?? EMPTY_CONVERSATION),
  );
  const { data: context } = useConversationJira(conversationId);
  const focus = context?.focus ?? null;
  const focusRead = context?.read ?? null;
  const reads = context?.reads;
  const agentQuestionsAt = context?.agentQuestionsAt ?? null;
  const entries = useMemo(
    () =>
      jiraThread(
        state,
        focus === null
          ? null
          : {
              readId: focus.readId,
              setAt: focus.setAt,
              issueKey: focus.issueKey,
              focusChangedFrom:
                focusRead !== null && focusRead.id === focus.readId
                  ? focusRead.focusChangedFrom
                  : null,
            },
        {
          ...(reads === undefined ? {} : { reads }),
          questions:
            conversationId !== null && focus !== null && agentQuestionsAt !== null
              ? { conversationId, at: agentQuestionsAt }
              : null,
        },
      ),
    [state, focus, focusRead, reads, agentQuestionsAt, conversationId],
  );
  return { entries, focusReadId: focus?.readId ?? null };
}

/** One entry of the Jira side, as an item of the message list. */
export function JiraThreadItem({
  entry,
  focusReadId,
}: {
  entry: JiraThreadEntry;
  focusReadId: string | null;
}) {
  return (
    <li className="py-1.5" data-testid="jira-thread-item">
      {entry.type === 'attempt' ? (
        <JiraAttemptCard attempt={entry.attempt} />
      ) : entry.type === 'questions' ? (
        <JiraQuestionsNotice conversationId={entry.conversationId} />
      ) : entry.type === 'read' ? (
        <JiraReadCard
          readId={entry.readId}
          focus={focusReadId === entry.readId}
          attemptId={entry.attemptId}
          at={entry.at}
        />
      ) : (
        <JiraFocusChange notice={entry.notice} />
      )}
    </li>
  );
}
