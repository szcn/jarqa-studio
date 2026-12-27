import type { AgentRun, ToolCallRecord } from '@studio/contracts';
import { lazy, Suspense } from 'react';
import { useAgentRun } from '../../api/definitionQueries';
import { Badge, StatusIndicator, type Tone } from '../../ds';
import { t, type MessageKey } from '../../i18n';
import { formatDuration, formatNumber, formatTime } from '../../lib/format';
import { Muted, PanelError, PanelLoading, Section } from './parts';

const Markdown = lazy(() =>
  import('../../chat/Markdown').then((module) => ({ default: module.Markdown })),
);

const RUN_STATUS: Record<AgentRun['status'], { key: MessageKey; tone: Tone }> = {
  running: { key: 'panels.agent_activity.run.status.running', tone: 'running' },
  // Ended in order; nothing was measured as passed, so it is neutral and never green.
  completed: { key: 'panels.agent_activity.run.status.completed', tone: 'neutral' },
  failed: { key: 'panels.agent_activity.run.status.failed', tone: 'failure' },
  cancelled: { key: 'panels.agent_activity.run.status.cancelled', tone: 'neutral' },
  interrupted: { key: 'panels.agent_activity.run.status.interrupted', tone: 'warning' },
};

const TOOL_STATUS: Record<ToolCallRecord['status'], { key: MessageKey; tone: Tone }> = {
  running: { key: 'panels.agent_activity.run.tool.running', tone: 'running' },
  completed: { key: 'panels.agent_activity.run.tool.completed', tone: 'neutral' },
  failed: { key: 'panels.agent_activity.run.tool.failed', tone: 'failure' },
  denied: { key: 'panels.agent_activity.run.tool.denied', tone: 'warning' },
};

/**
 * One agent run as the server recorded it: what the agent was given (skills by revision,
 * tools), every tool call with its outcome (a denied call did not run), and the result.
 * `agent.run.*` and the run's `tool.*` events read it again, so a running run is live.
 */
export function RunActivity({ runId }: { runId: string }) {
  const query = useAgentRun(runId);
  const run = query.data;
  if (!run) {
    if (query.isError) {
      return <PanelError error={query.error} onRetry={() => void query.refetch()} />;
    }
    return <PanelLoading />;
  }

  const status = RUN_STATUS[run.status];
  const meta: string[] = [formatTime(new Date(run.startedAt))];
  if (run.finishedAt) {
    meta.push(formatDuration(Date.parse(run.finishedAt) - Date.parse(run.startedAt)));
  }
  if (run.model) meta.push(t('chat.activity.model', { model: run.model }));
  if (run.usage) {
    meta.push(
      t('chat.activity.tokens', {
        input: formatNumber(run.usage.inputTokens),
        output: formatNumber(run.usage.outputTokens),
      }),
    );
  }
  const skipped = run.skippedSkills ?? [];

  return (
    <article
      data-testid="run-activity"
      data-run-id={run.id}
      data-status={run.status}
      className="flex min-w-0 flex-col gap-5 p-4"
    >
      <header className="flex flex-col gap-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="min-w-0 text-base font-semibold break-words text-fg">{run.agentName}</h3>
          <StatusIndicator
            tone={status.tone}
            label={t(status.key)}
            pulse={run.status === 'running'}
          />
        </div>
        <p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-fg-muted">
          <span className="font-mono break-all">{run.agentId}</span>
          <Badge>{t('panels.agent_activity.run.revision', { revision: run.agentRevision })}</Badge>
          <Badge>{run.taskType}</Badge>
          {meta.map((item) => (
            <span key={item}>· {item}</span>
          ))}
        </p>
      </header>

      <Section title={t('panels.agent_activity.run.input')}>
        <p className="text-sm break-words whitespace-pre-wrap text-fg-body">{run.input}</p>
      </Section>

      <Section title={t('panels.agent_activity.run.skills')} count={run.skills.length}>
        {run.skills.length === 0 ? (
          <Muted>{t('panels.agent_activity.run.noSkills')}</Muted>
        ) : (
          <ul className="flex flex-wrap gap-1.5" data-testid="run-skills">
            {run.skills.map((skill) => (
              <li
                key={skill.name}
                className="rounded-xs border border-line bg-panel px-1.5 py-0.5 font-mono text-xs text-fg-body"
              >
                {t('panels.agent_activity.run.skillRevision', skill)}
              </li>
            ))}
          </ul>
        )}
        {skipped.length > 0 ? (
          <ul className="flex flex-col gap-1" data-testid="run-skipped-skills">
            {skipped.map((skill) => (
              <li key={skill.name} className="flex flex-wrap items-center gap-2 text-sm">
                <Badge tone="warning">{t('panels.agent_activity.run.skipped')}</Badge>
                <span className="font-mono text-xs break-all text-fg-body">{skill.name}</span>
                <span className="text-fg-secondary">
                  {t(`panels.agent_activity.run.skipReason.${skill.reason}`)}
                </span>
              </li>
            ))}
          </ul>
        ) : null}
      </Section>

      <Section title={t('panels.agent_activity.run.tools')} count={run.tools.length}>
        {run.tools.length === 0 ? (
          <Muted>{t('panels.agent_activity.run.noTools')}</Muted>
        ) : (
          <p className="font-mono text-xs break-words text-fg-body">{run.tools.join(', ')}</p>
        )}
      </Section>

      <Section title={t('panels.agent_activity.run.toolCalls')} count={run.toolCalls.length}>
        {run.toolCalls.length === 0 ? (
          <Muted>{t('panels.agent_activity.run.noToolCalls')}</Muted>
        ) : (
          <ol className="flex flex-col" data-testid="run-tool-calls">
            {run.toolCalls.map((call) => {
              const state = TOOL_STATUS[call.status];
              return (
                <li
                  key={call.id}
                  data-status={call.status}
                  className="flex flex-col gap-1 border-b border-line-subtle px-1 py-2.5 last:border-b-0"
                >
                  <div className="flex items-center justify-between gap-3">
                    <span className="truncate font-mono text-sm text-fg">{call.tool}</span>
                    <StatusIndicator
                      tone={state.tone}
                      label={t(state.key)}
                      pulse={call.status === 'running'}
                    />
                  </div>
                  <p className="flex flex-wrap gap-x-2 text-xs break-words text-fg-muted">
                    <time dateTime={call.startedAt} className="font-mono">
                      {formatTime(new Date(call.startedAt))}
                    </time>
                    {call.finishedAt ? (
                      <span>
                        · {formatDuration(Date.parse(call.finishedAt) - Date.parse(call.startedAt))}
                      </span>
                    ) : null}
                    {call.summary ? <span>· {call.summary}</span> : null}
                  </p>
                  {call.detail ? (
                    <p className="text-xs break-words text-fg-secondary">{call.detail}</p>
                  ) : null}
                </li>
              );
            })}
          </ol>
        )}
      </Section>

      {run.error ? (
        <Section title={t('panels.agent_activity.run.error')}>
          <p role="alert" className="text-sm break-words text-failure">
            {run.error.message}
          </p>
        </Section>
      ) : null}

      <Section title={t('panels.agent_activity.run.output')}>
        {run.output === null || run.output === '' ? (
          <Muted>
            {t(
              run.status === 'running'
                ? 'panels.agent_activity.run.outputPending'
                : 'panels.agent_activity.run.noOutput',
            )}
          </Muted>
        ) : (
          <div data-testid="run-output" className="rounded-sm border border-line p-3">
            <Suspense fallback={<PanelLoading />}>
              <Markdown text={run.output} />
            </Suspense>
          </div>
        )}
      </Section>
    </article>
  );
}
