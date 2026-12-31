import type { AgentRun, MessagePart } from '@studio/contracts';
import { Bot, PanelRightOpen, ShieldOff } from 'lucide-react';
import { useState } from 'react';
import { useAgentRun } from '../../api/definitionQueries';
import { Button, Skeleton, StatusIndicator, type Tone } from '../../ds';
import { t, type MessageKey } from '../../i18n';
import { openRunPanel } from '../../workspace/draftsStore';
import { useAgentNames } from '../agentNames';
import { usageLimitText } from '../usageLimit';
import { partCardClass } from './DraftRefPart';

const STATUS_TONE: Record<AgentRun['status'], Tone> = {
  running: 'running',
  completed: 'success',
  failed: 'failure',
  cancelled: 'neutral',
  interrupted: 'warning',
};

/** Longest excerpt of a run's result shown in the conversation; the panel has all of it. */
export const RUN_SUMMARY_MAX = 280;

/**
 * Markdown read as plain words, for a one-paragraph preview: emphasis marks, heading and list
 * signs, code fences and link targets go; the words stay. Not a parser: what it does not know
 * it leaves as it is.
 */
export function plainText(markdown: string): string {
  return markdown
    .replace(/^```[^\n]*$/gm, '')
    .replace(/!?\[([^\]\n]*)\]\([^)\n]*\)/g, '$1')
    .replace(/^\s{0,3}(?:#{1,6}|>|[-*+]|\d+[.)])\s+/gm, '')
    .replace(/(\*\*|__|~~)(?=\S)([^\n]*?\S)\1/g, '$2')
    .replace(/(^|[^\p{L}\p{N}*_])[*_](?=\S)([^*_\n]*?\S)[*_](?![\p{L}\p{N}])/gu, '$1$2')
    .replace(/`([^`\n]+)`/g, '$1');
}

export function excerpt(text: string, max = RUN_SUMMARY_MAX): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length <= max ? flat : `${flat.slice(0, max).trimEnd()}…`;
}

/** The run's state in words; a failed run that hit its time limit says so. */
export function runStatusLabel(run: Pick<AgentRun, 'status' | 'error'>): string {
  const label = t(`chat.parts.run.status.${run.status}`);
  return run.status === 'failed' && run.error?.code === 'timeout'
    ? `${label} · ${t('chat.parts.run.timedOut')}`
    : label;
}

/**
 * Work the answering agent gave to another agent (`agent.run`). That agent ran in its own
 * context; the conversation shows who it was, how the run ended, a short excerpt of what came
 * back and the tool calls it was refused. Everything is the stored run record.
 */
export function AgentRunPart({ part }: { part: Extract<MessagePart, { type: 'agent_run' }> }) {
  const { data: run, isError } = useAgentRun(part.runId);
  const names = useAgentNames();
  const [limit, setLimit] = useState(false);
  const agentName = run?.agentName ?? names.name(part.agentId);
  const denied = run?.toolCalls.filter((call) => call.status === 'denied') ?? [];

  return (
    <section
      className={partCardClass}
      aria-label={t('chat.parts.run.title', { agent: agentName })}
      data-testid="agent-run"
      data-run-id={part.runId}
      data-agent-id={part.agentId}
      data-status={run?.status}
    >
      <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-2">
        <Bot className="size-4 shrink-0 text-ai" aria-hidden="true" />
        <div className="flex min-w-0 flex-1 basis-40 flex-col">
          <span className="font-medium break-words text-fg">
            {t('chat.parts.run.title', { agent: agentName })}
          </span>
          {run ? (
            <StatusIndicator
              tone={STATUS_TONE[run.status]}
              pulse={run.status === 'running'}
              label={runStatusLabel(run)}
              data-testid="agent-run-status"
            />
          ) : isError ? (
            <span className="text-xs text-fg-secondary" role="status">
              {t('chat.parts.run.loadError')}
            </span>
          ) : (
            <span role="status" aria-label={t('chat.parts.run.loading')}>
              <Skeleton className="mt-1 h-3 w-24" />
            </span>
          )}
        </div>
        <Button
          size="sm"
          icon={<PanelRightOpen className="size-3.5" aria-hidden="true" />}
          onClick={() => setLimit(openRunPanel(part.runId, { title: agentName }) === null)}
          data-testid="agent-run-open"
          className="pointer-coarse:h-10"
        >
          {t('chat.parts.run.openDetail')}
        </Button>
      </div>
      {run ? (
        <dl className="flex flex-col gap-1.5 text-xs">
          <div className="flex min-w-0 gap-2">
            <dt className="w-12 shrink-0 text-fg-muted">{t('chat.parts.run.task')}</dt>
            <dd className="min-w-0 break-words text-fg-body">{excerpt(run.input)}</dd>
          </div>
          {run.status === 'running' ? null : (
            <div className="flex min-w-0 gap-2">
              <dt className="w-12 shrink-0 text-fg-muted">{t('chat.parts.run.result')}</dt>
              <dd className="min-w-0 break-words text-fg-body" data-testid="agent-run-result">
                {run.error ? (
                  <span className="text-failure">
                    {t(`chat.messageError.${run.error.code}` as MessageKey)}
                    {usageLimitText(run.error) !== null ? (
                      // #653: the usage limit is used up; when it resets, in the browser's time.
                      <span className="block text-fg-body" data-testid="agent-run-usage-limit">
                        {usageLimitText(run.error)}
                      </span>
                    ) : null}
                    {run.error.message ? (
                      <span className="block font-mono text-fg-secondary">{run.error.message}</span>
                    ) : null}
                  </span>
                ) : run.status === 'interrupted' ? (
                  t('chat.parts.run.interruptedNote')
                ) : run.output?.trim() ? (
                  excerpt(plainText(run.output))
                ) : (
                  t('chat.parts.run.noOutput')
                )}
              </dd>
            </div>
          )}
        </dl>
      ) : null}
      {denied.length > 0 ? (
        <div
          className="flex min-w-0 items-start gap-2 rounded-sm bg-warning-soft px-2.5 py-2 text-xs"
          data-testid="agent-run-denied"
        >
          <ShieldOff className="mt-px size-3.5 shrink-0 text-warning" aria-hidden="true" />
          <div className="flex min-w-0 flex-col gap-0.5">
            <span className="font-medium text-fg">{t('chat.parts.run.denied')}</span>
            <ul className="flex flex-wrap gap-x-3 font-mono text-fg-body">
              {denied.map((call) => (
                <li key={call.id} className="break-all">
                  {call.tool}
                </li>
              ))}
            </ul>
            <span className="text-fg-secondary">{t('chat.parts.run.deniedNote')}</span>
          </div>
        </div>
      ) : null}
      {limit ? (
        <p className="text-xs text-warning" role="alert">
          {t('chat.parts.panelLimit')}
        </p>
      ) : null}
    </section>
  );
}
