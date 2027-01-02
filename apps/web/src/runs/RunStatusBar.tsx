import { runPartialPass, type TestCase, type TestRun } from '@studio/contracts';
import { Link } from '@tanstack/react-router';
import type { ReactNode } from 'react';
import { Badge } from '../ds';
import { t } from '../i18n';
import { stepText } from '../lib/stepText';
import { activeAgent, isLiveState, runProgress, runScopedSkills } from './model';
import { ProxyNote, ResultLabel, RunDuration, RunStateLabel, VerdictSourceLabel } from './parts';
import { RUN_STATE } from './status';
import { brandCase } from '../lib/brandCase';

function Cell({
  label,
  testId,
  wide,
  children,
}: {
  label: string;
  testId: string;
  wide?: boolean;
  children: ReactNode;
}) {
  return (
    <div
      className={
        wide ? 'flex min-w-0 flex-col gap-0.5 @md:col-span-2' : 'flex min-w-0 flex-col gap-0.5'
      }
      data-testid={testId}
    >
      <dt className="kicker">{brandCase(label)}</dt>
      <dd className="min-w-0 text-sm text-fg-body">{children}</dd>
    </div>
  );
}

const muted = (text: string) => <span className="text-fg-muted">{text}</span>;

/**
 * The status bar of a run: lifecycle, result (apart), the agent calling tools now with its
 * skills, the task, the current test and step, the time taken and the tests finished.
 * Everything is the server's own state; a percentage appears only where the total is measured.
 */
export function RunStatusBar({
  run,
  cases,
  waits,
  online,
  controls,
}: {
  run: TestRun;
  cases: readonly TestCase[];
  /** K-466: what a run that goes on with its second platform waits for, in the server's words. */
  waits: string | null;
  /**
   * False while the state shown cannot be trusted to be current (the server is unreachable, or
   * the last read of the run failed): the clock and the pulse stop instead of pretending to be
   * live.
   */
  online: boolean;
  controls: ReactNode;
}) {
  const live = isLiveState(run.state);
  const agent = activeAgent(run);
  const scoped = runScopedSkills(run);
  const skills = [...(agent?.skills ?? []), ...scoped];
  // K-467: in half of the card a long list of skills stands one badge per line, a tall column
  // beside one line of text. From four skills on, the agent and its skills each take a full row.
  const manySkills = skills.length > 3;
  const currentCase = cases.find((testCase) => testCase.id === run.currentCaseId) ?? null;
  const progress = runProgress(run);
  const pendingPause = run.pausePending && live && run.state !== 'paused';

  return (
    <section
      aria-label={t('run.status.label')}
      data-testid="run-status-bar"
      data-state={run.state}
      className="flex flex-col gap-3 rounded-md border border-line bg-panel p-4"
    >
      <div className="flex flex-wrap items-start gap-x-4 gap-y-3">
        <div className="flex min-w-0 flex-1 basis-64 flex-col gap-1.5">
          <h1 className="text-base font-semibold text-pretty text-fg" data-testid="run-title">
            {run.title}
          </h1>
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5">
            <span className="flex items-center gap-1.5">
              <span className="kicker">{t('run.lifecycle')}</span>
              <RunStateLabel run={run} variant="pill" still={!online} />
            </span>
            <span className="flex items-center gap-1.5">
              <span className="kicker">{t('run.result.label')}</span>
              <ResultLabel result={run.result} partialPass={runPartialPass(run)} />
              <VerdictSourceLabel run={run} />
            </span>
            <span className="flex items-center gap-1.5">
              <span className="kicker">
                {t(live ? 'run.status.elapsed' : 'run.status.duration')}
              </span>
              <RunDuration run={run} ticking={online} />
            </span>
          </div>
        </div>
      </div>

      {/*
        Above everything that changes while the run goes on (the hint of the state, the pending
        pause note, the reason): those lines come and go, and controls under them moved away
        from the pointer between "stop" and its confirmation (#139).
      */}
      {controls ? <div className="border-t border-line-subtle pt-3">{controls}</div> : null}

      <p className="text-sm text-pretty text-fg-secondary" data-testid="run-state-hint">
        {t(RUN_STATE[run.state].hintKey)}
        {live ? null : (
          <>
            {' '}
            {t(
              run.result === null
                ? 'run.resultHint.notCompleted'
                : run.verdictSource === 'agent'
                  ? 'run.resultHint.agent'
                  : 'run.resultHint.derived',
            )}
          </>
        )}
      </p>
      {pendingPause ? (
        <p
          role="status"
          className="rounded-sm border border-line bg-warning-soft px-3 py-2 text-sm text-pretty text-fg-body"
          data-testid="run-pause-pending"
        >
          {t('run.status.pausePendingNote')}
        </p>
      ) : null}
      {waits !== null && live ? (
        <p
          role="status"
          className="rounded-sm border border-line px-3 py-2 text-sm text-pretty text-fg-body"
          data-testid="run-waits"
        >
          {waits}
        </p>
      ) : null}
      {run.stateReason ? (
        <p className="text-sm text-pretty text-fg-body" data-testid="run-state-reason">
          {t('run.reason', { reason: run.stateReason })}
        </p>
      ) : null}

      <dl className="grid grid-cols-1 gap-x-6 gap-y-3 border-t border-line-subtle pt-3 @md:grid-cols-2">
        <Cell
          label={t(live ? 'run.status.agent' : 'run.status.lastAgent')}
          testId="run-active-agent"
          wide={manySkills}
        >
          {agent ? (
            <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
              <Link
                to="/agents/$agentId"
                params={{ agentId: agent.id }}
                className="rounded-xs font-medium text-fg underline-offset-2 hover:underline"
              >
                {agent.name}
              </Link>
              <span className="font-mono text-xs text-fg-muted">{agent.id}</span>
            </span>
          ) : (
            muted(
              t(
                !live
                  ? 'run.status.endedAgent'
                  : run.mode === 'replay'
                    ? 'run.status.replayAgent'
                    : 'run.status.noAgent',
              ),
            )
          )}
        </Cell>
        {agent === null && scoped.length === 0 ? null : (
          <Cell label={t('run.status.skills')} testId="run-active-skills" wide={manySkills}>
            {skills.length === 0 ? (
              muted(t('run.status.noSkills'))
            ) : (
              <ul className="flex flex-wrap gap-x-3 gap-y-1.5">
                {skills.map((skill) => (
                  <li
                    key={`${skill.agentId ?? ''}/${skill.name}`}
                    className="flex items-center gap-1.5"
                    data-scope={skill.agentId === null ? 'run' : 'agent'}
                  >
                    <Link
                      to="/skills/$name"
                      params={{ name: skill.name }}
                      className="rounded-xs"
                      title={t('run.summary.skillRevision', {
                        name: skill.name,
                        revision: skill.revision,
                      })}
                    >
                      <Badge>
                        <span lang="en">{skill.name}</span>
                      </Badge>
                    </Link>
                    {skill.agentId === null ? (
                      <span className="text-xs text-fg-muted">{t('run.status.runSkill')}</span>
                    ) : null}
                  </li>
                ))}
              </ul>
            )}
          </Cell>
        )}
        <Cell label={t('run.status.task')} testId="run-task" wide>
          <p className="line-clamp-3 text-pretty whitespace-pre-line" title={run.task}>
            {run.task}
          </p>
        </Cell>
        {live ? (
          <>
            <Cell label={t('run.status.currentCase')} testId="run-current-case">
              {currentCase ? currentCase.title : muted(t('run.status.noCase'))}
            </Cell>
            <Cell label={t('run.status.currentStep')} testId="run-current-step">
              {run.currentStep === null ? (
                muted(t('run.status.noStep'))
              ) : (
                <span className="[overflow-wrap:anywhere]" title={run.currentStep}>
                  {stepText(run.currentStep)}
                </span>
              )}
            </Cell>
          </>
        ) : null}
        <Cell label={t('run.status.environment')} testId="run-environment">
          <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <span>{run.environment.name}</span>
            <span className="font-mono text-xs break-all text-fg-secondary">
              {run.environment.baseUrl}
            </span>
            <Badge tone={run.environment.allowWrites ? 'warning' : 'neutral'}>
              {t(run.environment.allowWrites ? 'run.status.writesAllowed' : 'run.status.readOnly')}
            </Badge>
          </span>
          <ProxyNote proxy={run.environment.proxy} className="mt-1" />
        </Cell>
        <Cell label={t('run.status.progress')} testId="run-progress">
          {progress === null ? (
            muted(t('run.status.noTests'))
          ) : progress.percent === null ? (
            <span title={live ? t('run.status.progressNoTotal') : undefined}>
              {t('run.status.progressOpen', {
                done: progress.done,
                open: progress.total - progress.done,
              })}
            </span>
          ) : (
            <span className="flex flex-wrap items-center gap-x-3 gap-y-1">
              <span>
                {t('run.counts.progress', { done: progress.done, total: progress.total })}
              </span>
              <progress
                className="h-1.5 w-24 accent-(--status-running)"
                value={progress.done}
                max={progress.total}
                aria-label={t('run.status.progress')}
                data-testid="run-progress-bar"
              />
              <span className="font-mono text-xs text-fg-secondary" data-testid="run-percent">
                {t('run.status.progressPercent', { percent: progress.percent })}
              </span>
            </span>
          )}
        </Cell>
      </dl>
    </section>
  );
}
