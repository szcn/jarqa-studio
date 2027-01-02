import { TaskType, type AgentDetail, type AgentRun, type ToolCallRecord } from '@studio/contracts';
import { Ban, Play, Square } from 'lucide-react';
import { lazy, Suspense, useId, useState, type FormEvent } from 'react';
import { agentsApi } from '../api/agents';
import { ApiClientError } from '../api/client';
import { conflictKind } from '../api/conflict';
import { definitionKeys, useAgentRun, useAgentRuns } from '../api/definitionQueries';
import { queryClient } from '../api/queries';
import {
  Badge,
  Button,
  listCard,
  Select,
  Skeleton,
  StatusIndicator,
  Textarea,
  type SelectOption,
} from '../ds';
import { t } from '../i18n';
import { cx } from '../lib/cx';
import { formatDateTime, formatDuration, formatNumber } from '../lib/format';
import {
  deniedCalls,
  describeFailure,
  runDurationMs,
  TOOL_CALL_TONE,
  type WriteFailure,
} from './model';
import { FailureNotice, InlineConfirm, Notice, RunStatusLabel, Section } from './parts';

const Markdown = lazy(() =>
  import('../chat/Markdown').then((module) => ({ default: module.Markdown })),
);

function ToolCall({ call }: { call: ToolCallRecord }) {
  const denied = call.status === 'denied';
  return (
    <li
      className={cx(
        'flex flex-col gap-1 border-b border-line-subtle px-3 py-2.5 last:border-b-0',
        denied && 'bg-warning-soft',
      )}
      data-testid="run-tool-call"
      data-status={call.status}
      data-tool={call.tool}
    >
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        {denied ? <Ban className="size-3.5 shrink-0 text-warning" aria-hidden="true" /> : null}
        <span className="font-mono text-sm text-fg">{call.tool}</span>
        <StatusIndicator
          tone={TOOL_CALL_TONE[call.status]}
          pulse={call.status === 'running'}
          label={t(`agents.run.tool.${call.status}`)}
        />
      </div>
      {call.summary ? (
        <p className="text-sm break-words text-fg-secondary">{call.summary}</p>
      ) : null}
      {call.detail ? <p className="text-sm break-words text-fg-body">{call.detail}</p> : null}
      {denied && !call.detail ? (
        <p className="text-sm text-fg-body">{t('agents.run.deniedNote')}</p>
      ) : null}
    </li>
  );
}

function Facts({ run }: { run: AgentRun }) {
  const duration = runDurationMs(run);
  const facts: [string, string][] = [
    [t('agents.run.taskType'), t(`agents.taskType.${run.taskType}`)],
    [t('agents.run.started'), formatDateTime(run.startedAt)],
    [
      t('agents.run.duration'),
      duration === null ? t('agents.run.stillRunning') : formatDuration(duration),
    ],
    [t('agents.run.revision'), String(run.agentRevision)],
    [t('agents.run.model'), run.model ?? t('agents.run.modelUnknown')],
  ];
  if (run.usage)
    facts.push([
      t('agents.run.usage'),
      t('agents.run.tokens', {
        input: formatNumber(run.usage.inputTokens),
        output: formatNumber(run.usage.outputTokens),
      }),
    ]);
  return (
    <dl className="grid grid-cols-2 gap-x-6 gap-y-2 @2xl:grid-cols-3">
      {facts.map(([label, value]) => (
        <div key={label} className="flex min-w-0 flex-col gap-0.5">
          <dt className="text-xs text-fg-muted">{label}</dt>
          <dd className="text-sm break-words text-fg">{value}</dd>
        </div>
      ))}
    </dl>
  );
}

/**
 * One run, read from the server and kept current by `agent.run.*` and `tool.*` events (they
 * invalidate the run query). Nothing is derived: tools, skills and refusals are the record's.
 */
export function RunView({ runId }: { runId: string }) {
  const query = useAgentRun(runId);
  const [cancelling, setCancelling] = useState(false);
  const [failure, setFailure] = useState<WriteFailure | null>(null);

  // A run already read stays in view when a later read fails; the next event reads it again.
  if (query.data === undefined)
    return query.isError ? (
      <FailureNotice failure={describeFailure(query.error)} testId="run-load-error" />
    ) : (
      <div className="flex flex-col gap-2" aria-busy="true" data-testid="run-loading">
        <Skeleton className="h-4 w-40" />
        <Skeleton className="h-4 w-72 max-w-full" />
      </div>
    );

  const run = query.data;
  const denied = deniedCalls(run);
  const skipped = run.skippedSkills ?? [];

  async function cancel() {
    setCancelling(true);
    setFailure(null);
    try {
      queryClient.setQueryData(definitionKeys.run(runId), await agentsApi.cancelRun(runId));
      void queryClient.invalidateQueries({ queryKey: definitionKeys.agentRuns(run.agentId) });
    } catch (error) {
      setFailure(describeFailure(error));
    } finally {
      setCancelling(false);
    }
  }

  return (
    <div
      className="flex flex-col gap-4 rounded-md border border-line bg-panel p-4"
      data-testid="run-view"
      data-run={run.id}
      data-status={run.status}
    >
      <div className="flex flex-wrap items-center gap-3">
        <RunStatusLabel status={run.status} />
        <span className="font-mono text-xs text-fg-muted">{run.id}</span>
        {run.parentRunId ? <Badge>{t('agents.run.delegated')}</Badge> : null}
        {run.conversationId ? <Badge>{t('agents.run.fromConversation')}</Badge> : null}
        {run.status === 'running' ? (
          <Button
            size="sm"
            className="ml-auto"
            loading={cancelling}
            icon={<Square className="size-3.5" aria-hidden="true" />}
            onClick={() => void cancel()}
            data-testid="run-cancel"
          >
            {t('agents.run.cancel')}
          </Button>
        ) : null}
      </div>

      {failure ? <FailureNotice failure={failure} testId="run-cancel-error" /> : null}
      {run.status === 'interrupted' ? (
        <Notice tone="warning" testId="run-interrupted">
          {t('agents.run.interruptedNote')}
        </Notice>
      ) : null}
      {run.status === 'cancelled' ? (
        <Notice testId="run-cancelled">{t('agents.run.cancelledNote')}</Notice>
      ) : null}
      {run.error ? (
        <Notice
          tone="failure"
          testId="run-error"
          title={t(
            run.error.code === 'timeout' ? 'agents.run.timeoutTitle' : 'agents.run.failedTitle',
          )}
        >
          <p className="break-words">{run.error.message}</p>
          <p className="font-mono text-xs text-fg-muted">{run.error.code}</p>
        </Notice>
      ) : null}
      {denied.length > 0 ? (
        <Notice tone="warning" testId="run-denied">
          {t('agents.run.deniedSummary', {
            count: denied.length,
            tools: [...new Set(denied.map((call) => call.tool))].join(', '),
          })}
        </Notice>
      ) : null}

      <Facts run={run} />

      <div className="flex flex-col gap-1.5">
        <h4 className="text-xs font-medium text-fg-secondary">{t('agents.run.input')}</h4>
        <p className="text-sm break-words whitespace-pre-wrap text-fg-body" data-testid="run-input">
          {run.input}
        </p>
      </div>

      <div className="flex flex-col gap-1.5">
        <h4 className="text-xs font-medium text-fg-secondary">{t('agents.run.skills')}</h4>
        {run.skills.length === 0 ? (
          <p className="text-sm text-fg-muted">{t('agents.run.noSkills')}</p>
        ) : (
          <ul className="flex flex-wrap gap-1.5" data-testid="run-skills">
            {run.skills.map((skill) => (
              <li
                key={skill.name}
                className="rounded-xs border border-line bg-sunken px-1.5 py-0.5 font-mono text-xs text-fg-body"
              >
                {t('agents.run.skillRevision', { name: skill.name, revision: skill.revision })}
              </li>
            ))}
          </ul>
        )}
        {skipped.length > 0 ? (
          <Notice tone="warning" testId="run-skipped-skills">
            <p>{t('agents.run.skippedSkills')}</p>
            <ul className="flex flex-col gap-0.5">
              {skipped.map((skill) => (
                <li key={skill.name}>
                  <span className="font-mono text-xs">{skill.name}</span>
                  {': '}
                  {t(`agents.run.skipReason.${skill.reason}`)}
                </li>
              ))}
            </ul>
          </Notice>
        ) : null}
      </div>

      <div className="flex flex-col gap-1.5">
        <h4 className="text-xs font-medium text-fg-secondary">{t('agents.run.tools')}</h4>
        {run.tools.length === 0 ? (
          <p className="text-sm text-fg-muted">{t('agents.run.noTools')}</p>
        ) : (
          <ul className="flex flex-wrap gap-1.5" data-testid="run-tools">
            {run.tools.map((tool) => (
              <li
                key={tool}
                className="rounded-xs border border-line bg-sunken px-1.5 py-0.5 font-mono text-xs text-fg-body"
              >
                {tool}
              </li>
            ))}
          </ul>
        )}
      </div>

      <div className="flex flex-col gap-1.5">
        <h4 className="text-xs font-medium text-fg-secondary">
          {t('agents.run.toolCalls', { count: run.toolCalls.length })}
        </h4>
        {run.toolCalls.length === 0 ? (
          <p className="text-sm text-fg-muted">{t('agents.run.noToolCalls')}</p>
        ) : (
          <ol className="rounded-sm border border-line" data-testid="run-tool-calls">
            {run.toolCalls.map((call) => (
              <ToolCall key={call.id} call={call} />
            ))}
          </ol>
        )}
      </div>

      <div className="flex flex-col gap-1.5">
        <h4 className="text-xs font-medium text-fg-secondary">{t('agents.run.output')}</h4>
        {run.output === null || run.output === '' ? (
          <p className="text-sm text-fg-muted" data-testid="run-no-output">
            {t(run.status === 'running' ? 'agents.run.outputPending' : 'agents.run.noOutput')}
          </p>
        ) : (
          <div
            className="rounded-sm border border-line bg-sunken px-3 py-2.5"
            data-testid="run-output"
          >
            <Suspense
              fallback={<p className="text-sm whitespace-pre-wrap text-fg-body">{run.output}</p>}
            >
              <Markdown text={run.output} className="text-sm" />
            </Suspense>
          </div>
        )}
      </div>
    </div>
  );
}

/**
 * Trial task: runs the SAVED agent outside a conversation. It is a real model call, started
 * only by the button; the run is then followed live.
 */
export function TrialTab({ detail, unsaved }: { detail: AgentDetail; unsaved: boolean }) {
  const agent = detail.agent;
  const [input, setInput] = useState('');
  const [taskType, setTaskType] = useState<TaskType>(
    detail.definition.supportedTasks[0] ?? 'general',
  );
  const [runId, setRunId] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);
  // B71-17 (K-174): a real model call is confirmed first, like the narrative and the provider test.
  const [confirming, setConfirming] = useState(false);
  const [failure, setFailure] = useState<WriteFailure | null>(null);
  const [refusal, setRefusal] = useState<string | null>(null);
  const taskLabelId = useId();
  const options: SelectOption<TaskType>[] = TaskType.options.map((value) => ({
    value,
    label: t(`agents.taskType.${value}`),
  }));
  const blocked =
    agent.status !== 'enabled'
      ? t('agents.trial.notEnabled')
      : !agent.valid
        ? t('agents.trial.invalid')
        : null;

  function ask(event: FormEvent) {
    event.preventDefault();
    if (input.trim() === '' || starting || blocked !== null) return;
    setConfirming(true);
  }

  async function start() {
    setConfirming(false);
    if (input.trim() === '' || starting || blocked !== null) return;
    setStarting(true);
    setFailure(null);
    setRefusal(null);
    try {
      const run = await agentsApi.startRun(agent.id, { input: input.trim(), taskType });
      queryClient.setQueryData(definitionKeys.run(run.id), run);
      void queryClient.invalidateQueries({ queryKey: definitionKeys.agentRuns(agent.id) });
      setRunId(run.id);
    } catch (error) {
      // A 409 on start carries no machine-readable kind: the server's sentence is the reason
      // (every run slot is taken, the provider has no tool use, the agent was disabled, …).
      if (conflictKind(error) !== null && error instanceof ApiClientError)
        setRefusal(error.message);
      else setFailure(describeFailure(error));
    } finally {
      setStarting(false);
    }
  }

  return (
    <div className="flex flex-col gap-6" data-testid="agent-tab-trial">
      <Section title={t('agents.trial.title')} description={t('agents.trial.body')}>
        {unsaved ? (
          <Notice tone="warning" testId="agent-trial-unsaved">
            {t('agents.trial.unsaved')}
          </Notice>
        ) : null}
        {blocked ? (
          <Notice tone="warning" testId="agent-trial-blocked">
            {blocked}
          </Notice>
        ) : null}
        {agent.unavailableTools.length > 0 ? (
          <Notice testId="agent-trial-unavailable-tools">
            {t('agents.trial.unavailableTools', { tools: agent.unavailableTools.join(', ') })}
          </Notice>
        ) : null}
        <form className="flex flex-col gap-3" onSubmit={ask}>
          <Textarea
            label={t('agents.trial.input')}
            hint={t('agents.trial.inputHint')}
            value={input}
            rows={3}
            disabled={blocked !== null}
            onChange={(event) => setInput(event.target.value)}
            data-testid="agent-trial-input"
          />
          <div className="flex flex-wrap items-end justify-between gap-3">
            <div className="flex min-w-0 flex-col gap-1.5">
              <span id={taskLabelId} className="text-xs font-medium text-fg-secondary">
                {t('agents.run.taskType')}
              </span>
              <Select
                value={taskType}
                onValueChange={(value) => setTaskType(value)}
                options={options}
                disabled={blocked !== null}
                aria-labelledby={taskLabelId}
                data-testid="agent-trial-task-type"
              />
            </div>
            <Button
              type="submit"
              variant="primary"
              disabled={input.trim() === '' || blocked !== null || confirming}
              loading={starting}
              icon={<Play className="size-3.5" aria-hidden="true" />}
              data-testid="agent-trial-start"
            >
              {t('agents.trial.start')}
            </Button>
          </div>
        </form>
        {confirming ? (
          <InlineConfirm
            title={t('agents.trial.confirmTitle')}
            body={t('agents.trial.confirmBody')}
            confirmLabel={t('agents.trial.confirm')}
            onConfirm={() => void start()}
            onCancel={() => setConfirming(false)}
            testId="agent-trial-confirm"
          />
        ) : null}
        {failure ? <FailureNotice failure={failure} testId="agent-trial-error" /> : null}
        {refusal ? (
          <Notice tone="failure" testId="agent-trial-refused" title={t('agents.trial.refused')}>
            {refusal}
          </Notice>
        ) : null}
      </Section>
      {runId === null ? null : (
        <Section measure="column" title={t('agents.trial.result')}>
          <RunView runId={runId} />
        </Section>
      )}
    </div>
  );
}

/** Every run of the agent, newest first: trial tasks, conversation runs and delegated work. */
export function RunsTab({ agentId }: { agentId: string }) {
  const runs = useAgentRuns(agentId);
  const [openId, setOpenId] = useState<string | null>(null);

  if (runs.isPending)
    return (
      <div className="flex flex-col gap-2" aria-busy="true" data-testid="agent-tab-runs">
        <Skeleton className="h-4 w-56" />
        <Skeleton className="h-4 w-72 max-w-full" />
      </div>
    );
  if (runs.isError)
    return (
      <div data-testid="agent-tab-runs">
        <FailureNotice failure={describeFailure(runs.error)} testId="agent-runs-error" />
      </div>
    );

  const items = [...runs.data.items].sort((a, b) => b.startedAt.localeCompare(a.startedAt));
  return (
    <div className="flex flex-col gap-4" data-testid="agent-tab-runs">
      <Section measure="column" title={t('agents.runs.title')} description={t('agents.runs.body')}>
        {items.length === 0 ? (
          <Notice testId="agent-runs-empty">{t('agents.runs.empty')}</Notice>
        ) : (
          <ul className={listCard} data-testid="agent-runs">
            {items.map((run) => {
              const open = openId === run.id;
              const duration = runDurationMs(run);
              const denied = deniedCalls(run).length;
              return (
                <li
                  key={run.id}
                  className="flex flex-col gap-1.5 border-b border-line-subtle px-4 py-2.5 last:border-b-0"
                  data-testid="agent-run-row"
                  data-run={run.id}
                  data-status={run.status}
                >
                  <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
                    <RunStatusLabel status={run.status} />
                    {run.error?.code === 'timeout' ? (
                      <Badge tone="failure">{t('agents.run.timeoutBadge')}</Badge>
                    ) : null}
                    <span className="text-xs text-fg-secondary">
                      {t(`agents.taskType.${run.taskType}`)}
                    </span>
                    <time dateTime={run.startedAt} className="text-xs text-fg-muted">
                      {formatDateTime(run.startedAt)}
                    </time>
                    {duration === null ? null : (
                      <span className="text-xs text-fg-muted">{formatDuration(duration)}</span>
                    )}
                    {denied > 0 ? (
                      <Badge tone="warning">{t('agents.runs.denied', { count: denied })}</Badge>
                    ) : null}
                    <Button
                      size="sm"
                      className="ml-auto"
                      aria-expanded={open}
                      onClick={() => setOpenId(open ? null : run.id)}
                      data-testid="agent-run-toggle"
                    >
                      {t(open ? 'agents.runs.hide' : 'agents.runs.show')}
                    </Button>
                  </div>
                  <p className="line-clamp-2 text-sm break-words text-fg-body @3xl:line-clamp-1">
                    {run.input}
                  </p>
                  {open ? (
                    <div className="pt-1.5 pb-1">
                      <RunView runId={run.id} />
                    </div>
                  ) : null}
                </li>
              );
            })}
          </ul>
        )}
      </Section>
    </div>
  );
}
