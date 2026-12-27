import { messageText, type Message } from '@studio/contracts';
import { Activity } from 'lucide-react';
import { useMemo } from 'react';
import { ActivityFeed } from '../../chat/ActivityFeed';
import { AgentWatchBar } from '../../chat/AgentWatchBar';
import { selectMessageIds, useChat } from '../../chat/store';
import { EmptyState, StatusIndicator, type Tone } from '../../ds';
import { t, type MessageKey } from '../../i18n';
import { formatDuration, formatNumber, formatTime } from '../../lib/format';
import type { WorkspacePanelProps } from '../registry';
import { Muted, Section } from './parts';
import { RunActivity } from './RunActivity';

interface ActivityEntry {
  id: string;
  kind: 'reply' | 'tool';
  title: string;
  tone: Tone;
  status: string;
  running: boolean;
  at: string;
  details: string[];
}

const REPLY_TONE: Record<Message['status'], Tone> = {
  streaming: 'running',
  completed: 'success',
  cancelled: 'neutral',
  failed: 'failure',
  interrupted: 'warning',
};
const TOOL_TONE = {
  running: 'running',
  succeeded: 'success',
  failed: 'failure',
  denied: 'warning',
} as const;

/**
 * What the assistant actually did in a conversation, from its stored messages: each reply
 * (state, model, duration, usage) and each tool call inside it. Nothing is inferred.
 */
export function activityEntries(messages: readonly Message[]): ActivityEntry[] {
  const entries: ActivityEntry[] = [];
  for (const message of messages) {
    if (message.role !== 'assistant') continue;
    const details: string[] = [];
    if (message.model) details.push(t('chat.activity.model', { model: message.model }));
    if (message.completedAt) {
      details.push(formatDuration(Date.parse(message.completedAt) - Date.parse(message.createdAt)));
    }
    if (message.usage) {
      details.push(
        t('chat.activity.tokens', {
          input: formatNumber(message.usage.inputTokens),
          output: formatNumber(message.usage.outputTokens),
        }),
      );
    }
    if (message.error) details.push(message.error.message);
    entries.push({
      id: message.id,
      kind: 'reply',
      title: t('chat.activity.reply'),
      tone: REPLY_TONE[message.status],
      status: t(`chat.activity.replyStatus.${message.status}` as MessageKey),
      running: message.status === 'streaming',
      at: message.createdAt,
      details,
    });
    for (const part of message.parts) {
      if (part.type !== 'tool_activity') continue;
      entries.push({
        id: `${message.id}:${part.toolUseId}`,
        kind: 'tool',
        title: t('chat.activity.tool', { tool: part.tool }),
        tone: TOOL_TONE[part.status],
        status: t(`chat.tool.${part.status}` as MessageKey),
        running: part.status === 'running',
        at: message.createdAt,
        details: part.summary ? [part.summary] : [],
      });
    }
  }
  return entries.reverse();
}

function Empty({ title, body }: { title: string; body: string }) {
  return (
    <div className="flex h-full min-h-64 items-center justify-center p-6">
      <EmptyState
        headingLevel={3}
        icon={<Activity aria-hidden="true" />}
        title={title}
        description={body}
      />
    </div>
  );
}

/**
 * `target.runId`: that agent run (tool calls, skills given, result). Otherwise the activity of
 * the open conversation (or of the one the panel was opened for).
 */
export default function AgentActivityPanel(props: WorkspacePanelProps) {
  const { runId } = props.panel.target;
  return runId === undefined ? <ConversationActivity {...props} /> : <RunActivity runId={runId} />;
}

function ConversationActivity({ panel }: WorkspacePanelProps) {
  const activeId = useChat((state) => state.activeId);
  const ids = useChat(selectMessageIds);
  const messages = useChat((state) => state.messages);
  const target = panel.target.conversationId ?? activeId;
  const entries = useMemo(
    () => activityEntries(ids.flatMap((id) => messages[id] ?? [])),
    [ids, messages],
  );
  // Only the text length matters for the list; the reply itself is read in the conversation.
  const streamedLength = useMemo(() => {
    const running = ids
      .map((id) => messages[id])
      .find((message) => message?.status === 'streaming');
    return running ? messageText(running).length : null;
  }, [ids, messages]);

  if (target === null) {
    return (
      <Empty
        title={t('chat.activity.noConversation')}
        body={t('chat.activity.noConversationBody')}
      />
    );
  }
  if (target !== activeId) {
    return (
      <Empty
        title={t('chat.activity.otherConversation')}
        body={t('chat.activity.otherConversationBody')}
      />
    );
  }
  return (
    <div className="flex min-w-0 flex-col gap-5 p-4" data-testid="conversation-activity">
      <Section title={t('context.agents.title')}>
        <AgentWatchBar conversationId={target} />
      </Section>
      <Section title={t('context.activity.title')}>
        <ActivityFeed conversationId={target} />
      </Section>
      <Section title={t('context.activity.replies')} count={entries.length}>
        {entries.length === 0 ? (
          <Muted>{t('chat.activity.emptyBody')}</Muted>
        ) : (
          <Replies entries={entries} streamedLength={streamedLength} />
        )}
      </Section>
    </div>
  );
}

function Replies({
  entries,
  streamedLength,
}: {
  entries: ActivityEntry[];
  streamedLength: number | null;
}) {
  return (
    <ol
      aria-label={t('chat.activity.listLabel')}
      data-testid="agent-activity"
      data-streamed={streamedLength ?? undefined}
      className="flex flex-col"
    >
      {entries.map((entry) => (
        <li
          key={entry.id}
          data-kind={entry.kind}
          className="flex flex-col gap-1 border-b border-line-subtle px-1 py-2.5 last:border-b-0"
        >
          <div className="flex items-center justify-between gap-3">
            <span className="truncate text-sm font-medium text-fg">{entry.title}</span>
            <StatusIndicator tone={entry.tone} label={entry.status} pulse={entry.running} />
          </div>
          <p className="flex flex-wrap gap-x-2 text-xs break-words text-fg-muted">
            <time dateTime={entry.at} className="font-mono">
              {formatTime(new Date(entry.at))}
            </time>
            {entry.details.map((detail) => (
              <span key={detail}>· {detail}</span>
            ))}
          </p>
        </li>
      ))}
    </ol>
  );
}
