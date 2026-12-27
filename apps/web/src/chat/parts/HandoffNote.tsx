import { ArrowRightLeft } from 'lucide-react';
import { t } from '../../i18n';
import { useAgentNames } from '../agentNames';
import { selectHandoff, selectHandoffReason, useChat } from '../store';

/**
 * A line between messages where the agent that runs the conversation changed (an agent handed
 * it over with `conversation.handoff`, or the user picked another one). The change itself is
 * read from stored facts. The reason is the reply's own `handoff` part (its last part, kept by
 * the server), so it reads the same after a reload. Until that part has been read (the reply
 * has just ended) the reason of the live event stands in; a change the user made with the
 * picker has no part and no reason.
 */
export function HandoffNote({
  conversationId,
  messageId,
  toAgentId,
  latest,
}: {
  conversationId: string;
  /** The reply after which the agent changed; a handoff it asked for is its `handoff` part. */
  messageId: string;
  toAgentId: string | null;
  /** This is the conversation's most recent change: the one a live reason can belong to. */
  latest: boolean;
}) {
  const names = useAgentNames();
  const stored = useChat(selectHandoffReason(messageId, toAgentId));
  const live = useChat(selectHandoff(conversationId));
  const reason =
    stored !== undefined ? stored : latest && live?.toAgentId === toAgentId ? live.reason : null;
  return (
    <li
      data-testid="handoff-note"
      data-agent-id={toAgentId ?? ''}
      data-reason-source={stored !== undefined ? 'part' : reason ? 'event' : undefined}
      className="py-2"
    >
      <p className="mx-auto flex max-w-full flex-wrap items-center justify-center gap-x-2 gap-y-0.5 text-center text-xs text-fg-muted">
        <ArrowRightLeft className="size-3.5 shrink-0 text-ai" aria-hidden="true" />
        <span className="text-fg-secondary">
          {toAgentId === null
            ? t('chat.agent.handoffNone')
            : t('chat.agent.handoff', { agent: names.name(toAgentId) })}
        </span>
        {reason ? (
          <span className="basis-full break-words" data-testid="handoff-reason">
            {t('chat.agent.handoffReason', { reason })}
          </span>
        ) : null}
      </p>
    </li>
  );
}
