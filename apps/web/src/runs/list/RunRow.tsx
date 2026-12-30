import { runPartialPass, type TestRun, type TestRunListItem } from '@studio/contracts';
import { Link } from '@tanstack/react-router';
import { CornerDownRight } from 'lucide-react';
import type { ReactNode } from 'react';
import { Badge, buttonClass } from '../../ds';
import { t } from '../../i18n';
import { formatDateTime } from '../../lib/format';
import { VerdictBadge } from '../../reports/parts';
import { resultCounts } from '../model';
import { ProxyNote, ResultLabel, RunDuration, RunStateLabel, VerdictSourceLabel } from '../parts';
import { resultInfo, TEST_RESULT } from '../status';
import { runOpenTarget } from './filters';

const SKILLS_SHOWN = 3;
const minorLink = 'rounded-xs text-xs text-brand-text underline underline-offset-2';

function Field({
  label,
  children,
  wide = false,
  testId,
}: {
  label: string;
  children: ReactNode;
  wide?: boolean;
  testId?: string;
}) {
  return (
    <div
      className={
        wide ? 'col-span-2 flex min-w-0 flex-col gap-0.5' : 'flex min-w-0 flex-col gap-0.5'
      }
      data-testid={testId}
    >
      <dt className="kicker">{label}</dt>
      <dd className="min-w-0 text-sm text-fg-body">{children}</dd>
    </div>
  );
}

function Agents({ run }: { run: TestRun }) {
  if (run.agents.length === 0)
    return (
      <span className="text-fg-muted">
        {t(run.mode === 'replay' ? 'runs.mode.replay' : 'runs.noAgent')}
      </span>
    );
  const current =
    run.currentAgentId !== null && run.currentAgentId !== run.agents[0]?.id
      ? (run.agents.find((agent) => agent.id === run.currentAgentId)?.name ?? run.currentAgentId)
      : null;
  return (
    <span className="flex flex-col gap-0.5">
      {run.agents.map((agent) => (
        <span key={agent.id} className="flex flex-wrap items-baseline gap-x-1.5">
          <span className="text-fg-body">{agent.name}</span>
          {agent.version !== null ? (
            <span className="font-mono text-xs text-fg-secondary">{agent.version}</span>
          ) : null}
        </span>
      ))}
      {current !== null ? (
        <span className="text-xs text-fg-secondary">
          {t('runs.currentAgent', { agent: current })}
        </span>
      ) : null}
    </span>
  );
}

/** The skill versions the run recorded when it started; never the skills as they are today. */
function Skills({ run }: { run: TestRun }) {
  if (run.skills.length === 0)
    return <span className="text-fg-muted">{t('runs.list.noSkills')}</span>;
  const rest = run.skills.length - SKILLS_SHOWN;
  return (
    <span className="flex flex-col gap-0.5">
      {run.skills.slice(0, SKILLS_SHOWN).map((skill) => (
        <span
          key={`${skill.agentId ?? ''}/${skill.name}`}
          className="flex flex-wrap items-baseline gap-x-1.5"
        >
          <span className="break-all text-fg-body">{skill.name}</span>
          <span className="font-mono text-xs text-fg-secondary">
            {skill.version !== null ? `${skill.version} · ` : ''}
            {t('runs.list.revision', { revision: skill.revision })}
          </span>
        </span>
      ))}
      {rest > 0 ? (
        <span className="text-xs text-fg-muted">{t('runs.list.moreSkills', { count: rest })}</span>
      ) : null}
    </span>
  );
}

/**
 * The decision of a row: the server's verdict (`verdict`, the same value the report shows as
 * its overall verdict) with its first reason as the hover text, and below it the result the
 * run record holds, which is what the result filter matches. A server that does not send the
 * verdict yet leaves the recorded result as the only badge.
 */
function Decision({ run }: { run: TestRunListItem }) {
  // K-390 (item 12): the run's one name; the recorded result is not written below it.
  const partialPass = runPartialPass(run);
  if (run.verdict === undefined)
    return (
      <span className="flex flex-col items-start gap-0.5">
        <ResultLabel result={run.result} partialPass={partialPass} />
        <VerdictSourceLabel run={run} />
      </span>
    );
  return (
    <span className="flex flex-col items-start gap-0.5">
      <span
        className="inline-flex"
        data-testid="run-verdict"
        data-verdict={run.verdict}
        data-reason-code={run.verdictReasonCode ?? ''}
        title={run.verdictReason ?? undefined}
      >
        <VerdictBadge verdict={run.verdict} partialPass={partialPass} />
      </span>
      {partialPass ? null : (
        <span
          className="text-xs text-fg-secondary"
          data-testid="run-result"
          data-result={run.result ?? 'none'}
        >
          {t('runs.list.recordedResult', { result: t(resultInfo(run.result).labelKey) })}
        </span>
      )}
      <VerdictSourceLabel run={run} />
    </span>
  );
}

/**
 * One run of `/runs`. Lifecycle and decision are two badges and never merged; the test counts
 * are the server's own (`run.counts`). A run that is still going opens on the live run screen,
 * a run that has ended opens on its report (`runOpenTarget`). The title keeps that link; an
 * ended run also has two actions, in this order: "Raporu aç" (primary) and "Koşuyu aç".
 */
export function RunRow({ run, online }: { run: TestRunListItem; online: boolean }) {
  // The server names the source run in the row itself; null when that run no longer exists.
  const sourceTitle = run.rerunOfTitle ?? null;
  const counts = resultCounts(run.counts);
  const target = runOpenTarget(run);
  const titleClass =
    'min-w-0 rounded-xs text-sm font-semibold text-pretty text-fg underline-offset-2 hover:underline';
  return (
    <li
      className="flex flex-col gap-3 border-b border-line-subtle px-4 py-3.5 last:border-b-0"
      data-testid={`run-row-${run.id}`}
      data-state={run.state}
      data-result={run.result ?? 'none'}
      data-verdict={run.verdict ?? 'none'}
      data-opens={target.kind}
    >
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
        {target.kind === 'report' ? (
          <Link
            to={target.to}
            params={{ runId: run.id }}
            className={titleClass}
            aria-label={t('runs.list.openReport', { title: run.title })}
            data-testid="run-link"
          >
            {run.title}
          </Link>
        ) : (
          <Link
            to={target.to}
            params={{ runId: run.id }}
            className={titleClass}
            aria-label={t('runs.list.openLive', { title: run.title })}
            data-testid="run-link"
          >
            {run.title}
          </Link>
        )}
        {run.jiraKey ? (
          // FAZ 7: the linked Jira issue; the key narrows the list to that issue's runs.
          <Link
            to="/runs"
            search={{ jira: run.jiraKey } as never}
            className="rounded-xs font-mono text-xs text-brand-text underline underline-offset-2"
            aria-label={t('runs.list.jiraRunsOf', { key: run.jiraKey })}
            title={t('runs.list.jiraRunsOf', { key: run.jiraKey })}
            data-testid="run-jira"
            data-jira={run.jiraKey}
          >
            {run.jiraKey}
          </Link>
        ) : null}
        {run.mode === 'replay' ? <Badge>{t('runs.mode.replay')}</Badge> : null}
        {run.hasSensitiveEvidence ? <Badge tone="warning">{t('runs.sensitive')}</Badge> : null}
        <span className="ml-auto flex flex-wrap items-center gap-x-3 gap-y-1">
          <span className="text-xs text-fg-muted" data-testid="run-opens">
            {t(target.kind === 'report' ? 'runs.list.opensReport' : 'runs.list.opensLive')}
          </span>
          {target.kind === 'report' ? (
            <>
              <Link
                to={target.to}
                params={{ runId: run.id }}
                className={`${buttonClass('primary', 'sm')} pointer-coarse:h-10`}
                aria-label={t('runs.list.reportNamed', { title: run.title })}
                data-testid="run-report-link"
              >
                {t('runs.list.report')}
              </Link>
              <Link
                to="/runs/$runId"
                params={{ runId: run.id }}
                className={`${buttonClass('secondary', 'sm')} pointer-coarse:h-10`}
                aria-label={t('runs.list.runScreenNamed', { title: run.title })}
                data-testid="run-screen-link"
              >
                {t('runs.list.runScreen')}
              </Link>
            </>
          ) : run.conversationId !== null ? (
            <Link
              to="/c/$conversationId"
              params={{ conversationId: run.conversationId }}
              className={minorLink}
              aria-label={t('runs.list.workspaceNamed', { title: run.title })}
              data-testid="run-workspace-link"
            >
              {t('run.openInWorkspace')}
            </Link>
          ) : null}
        </span>
      </div>

      {run.rerunOf !== null ? (
        <p className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-xs text-fg-secondary">
          <CornerDownRight className="size-3.5 shrink-0 text-fg-muted" aria-hidden="true" />
          <span>{t('runs.list.source')}</span>
          {/* Only an ended run can be rerun, so the source always opens on its report. */}
          <Link
            to="/runs/$runId/report"
            params={{ runId: run.rerunOf }}
            className={minorLink}
            data-testid="run-source-link"
          >
            {sourceTitle ?? <span className="font-mono">{run.rerunOf}</span>}
          </Link>
        </p>
      ) : null}

      <dl className="grid grid-cols-2 gap-x-6 gap-y-3 @2xl:grid-cols-4">
        <Field label={t('runs.column.state')}>
          <RunStateLabel run={run} />
        </Field>
        <Field label={t(run.verdict === undefined ? 'runs.column.result' : 'runs.column.verdict')}>
          <Decision run={run} />
        </Field>
        <Field label={t('runs.column.started')}>
          {run.startedAt === null ? (
            <span className="text-fg-muted">{t('runs.notStarted')}</span>
          ) : (
            <time dateTime={run.startedAt} data-testid="run-row-started">
              {formatDateTime(run.startedAt)}
            </time>
          )}
        </Field>
        <Field label={t('runs.column.duration')}>
          <RunDuration run={run} ticking={online} />
        </Field>
        {run.owner ? (
          <Field label={t('runs.column.owner')} testId="run-row-owner">
            {run.owner.name}
          </Field>
        ) : null}
        <Field label={t('runs.column.agent')} testId="run-row-agent">
          <Agents run={run} />
        </Field>
        <Field label={t('runs.list.skills')} testId="run-row-skills">
          <Skills run={run} />
        </Field>
        <Field label={t('runs.column.environment')} wide testId="run-row-environment">
          <span className="flex flex-col">
            <span>{run.environment.name}</span>
            <span className="font-mono text-xs break-all text-fg-secondary">
              {run.environment.baseUrl}
            </span>
            <ProxyNote proxy={run.environment.proxy} />
          </span>
        </Field>
        <Field label={t('runs.column.tests')} wide testId="run-row-tests">
          <span className="flex flex-wrap items-center gap-x-3 gap-y-1">
            <span>{t('runs.testCount', { count: run.counts.total })}</span>
            {counts.map(({ result, count }) => (
              <span key={result} className="flex items-center gap-1.5" data-count={result}>
                <span className="font-mono text-xs text-fg tabular-nums">{count}</span>
                <Badge tone={TEST_RESULT[result].tone}>{t(TEST_RESULT[result].labelKey)}</Badge>
              </span>
            ))}
            {run.counts.open > 0 ? (
              <span className="text-xs text-fg-secondary">
                {t('runs.openCount', { count: run.counts.open })}
              </span>
            ) : null}
          </span>
        </Field>
      </dl>
    </li>
  );
}
