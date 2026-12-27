import { Eye, EyeOff } from 'lucide-react';
import { Button, StatusIndicator, type Tone } from '../ds';
import { t, type MessageKey } from '../i18n';
import { cx } from '../lib/cx';
import { sameAgent, useAgentWatch, useConversationAgents, useWatchedAgent } from './agentWatch';

const STATE: Record<string, { key: MessageKey; tone: Tone }> = {
  running: { key: 'context.agents.state.running', tone: 'running' },
  waiting_for_input: { key: 'context.agents.state.waiting_for_input', tone: 'warning' },
  paused: { key: 'context.agents.state.paused', tone: 'neutral' },
};

/**
 * The agents working in a conversation, each with "bu ajanı izle". Following one narrows the
 * activity and the focus suggestion to that agent in its run (`agentWatch`); the others keep
 * working and are still listed. An agent that stopped while it was followed stays named, so
 * the reader knows why the list went quiet, with the way back to everything.
 */
export function AgentWatchBar({ conversationId }: { conversationId: string }) {
  const agents = useConversationAgents(conversationId);
  const watched = useWatchedAgent(conversationId);
  const watch = useAgentWatch((state) => state.watch);
  const watchedActive = watched !== null && agents.some((agent) => sameAgent(watched, agent));

  if (agents.length === 0 && watched === null) {
    return (
      <p className="text-sm text-fg-muted" data-testid="agent-watch-empty">
        {t('context.agents.none')}
      </p>
    );
  }

  return (
    <div className="flex min-w-0 flex-col gap-2" data-testid="agent-watch">
      <ul aria-label={t('context.agents.label')} className="flex min-w-0 flex-col gap-1.5">
        {agents.map((agent) => {
          const on = sameAgent(watched, agent);
          const state = STATE[agent.state];
          return (
            <li
              key={`${agent.agentId}:${agent.runId ?? ''}`}
              data-agent={agent.agentId}
              data-run={agent.runId ?? ''}
              data-watched={on ? 'true' : 'false'}
              className={cx(
                'flex min-w-0 flex-wrap items-center justify-between gap-x-3 gap-y-1.5 rounded-sm border px-3 py-2',
                on ? 'border-line-strong bg-raised' : 'border-line bg-panel',
              )}
            >
              <span className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
                <span className="min-w-0 font-mono text-sm break-all text-fg">{agent.agentId}</span>
                <StatusIndicator
                  tone={state?.tone ?? 'neutral'}
                  label={state ? t(state.key) : agent.state}
                  pulse={agent.state === 'running'}
                />
                {agent.runId === null ? null : (
                  <span className="font-mono text-xs break-all text-fg-muted">
                    {t('context.agents.run', { id: agent.runId })}
                  </span>
                )}
              </span>
              <Button
                size="sm"
                aria-pressed={on}
                icon={
                  on ? (
                    <EyeOff className="size-3.5" aria-hidden="true" />
                  ) : (
                    <Eye className="size-3.5" aria-hidden="true" />
                  )
                }
                onClick={() => watch(conversationId, on ? null : agent)}
                data-testid="agent-watch-toggle"
              >
                {t(on ? 'context.agents.unwatch' : 'context.agents.watch')}
              </Button>
            </li>
          );
        })}
      </ul>
      {watched === null ? null : (
        <p
          role="status"
          data-testid="agent-watch-status"
          data-agent={watched.agentId}
          data-active={watchedActive ? 'true' : 'false'}
          className="flex min-w-0 flex-wrap items-center gap-2 text-xs text-fg-secondary"
        >
          <span className="min-w-0 break-words">
            {t(watchedActive ? 'context.agents.watching' : 'context.agents.watchingIdle', {
              agent: watched.agentId,
            })}
          </span>
          <Button
            size="sm"
            variant="ghost"
            onClick={() => watch(conversationId, null)}
            data-testid="agent-watch-all"
          >
            {t('context.agents.all')}
          </Button>
        </p>
      )}
    </div>
  );
}
