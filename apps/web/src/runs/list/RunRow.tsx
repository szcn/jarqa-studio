import { runPartialPass, type TestRun, type TestRunListItem } from '@studio/contracts';
import { Link } from '@tanstack/react-router';
import { CornerDownRight } from 'lucide-react';
import type { ReactNode } from 'react';
import { Badge, buttonClass, listHeadWide, listRowWide, listTitleWide } from '../../ds';
import { t } from '../../i18n';
import { cx } from '../../lib/cx';
import { formatDateTime } from '../../lib/format';
import { VerdictBadge } from '../../reports/parts';
import { resultCounts } from '../model';
import { ProxyNote, ResultLabel, RunDuration, RunStateLabel, VerdictSourceLabel } from '../parts';
import { resultInfo, TEST_RESULT } from '../status';
import { runOpenTarget } from './filters';
import { brandCase } from '../../lib/brandCase';

const SKILLS_SHOWN = 3;
const minorLink = 'rounded-xs text-xs text-brand-text underline underline-offset-2';

/**
 * The columns of the list as a table (container width of 64rem and up): the facts a run is
 * scanned by, each under its name in the head row. A run title is a sentence, so it is not a
 * cell among them: it has the line above to itself and is not cut to a column's width.
 */
const COLUMNS = '@5xl:grid-cols-[minmax(0,1fr)_17rem_8.5rem_7.5rem_5.5rem]';

/** The head row of the table; `RunRow` lays its facts out on the same columns. */
export function RunListHead() {
  return (
    <div aria-hidden="true" className={cx(listHeadWide, COLUMNS)}>
      <span>
        {t('runs.column.run')} · {t('runs.column.tests')}
      </span>
      <span>{t('runs.column.verdict')}</span>
      <span>{t('runs.column.state')}</span>
      <span>{t('runs.column.started')}</span>
      <span>{t('runs.column.duration')}</span>
    </div>
  );
}

/**
 * A fact with a column of its own: named above its value on a card, by the head in the table.
 * In the table the facts start on one line of the same height, so when one of them wraps (many
 * kinds of result in a narrow column) the others stay beside its first line.
 */
function Fact({
  label,
  children,
  className,
  testId,
}: {
  label: string;
  children: ReactNode;
  className?: string;
  testId?: string;
}) {
  return (
    <div
      className={cx('flex min-w-0 flex-col gap-0.5 @5xl:self-start', className)}
      data-testid={testId}
    >
      {/* In the table the head row shows the name; it stays here for a screen reader. */}
      <dt className="kicker @5xl:sr-only">{brandCase(label)}</dt>
      <dd className="min-w-0 text-sm text-fg-body @5xl:flex @5xl:min-h-5 @5xl:items-center">
        {children}
      </dd>
    </div>
  );
}

/**
 * What the run recorded about itself (agent, environment, skill versions): one quiet line, the
 * name in front of the value. On a card the value wraps; in the table it is cut at its end.
 * `stacked` puts the name above the value on a narrow card, for a long name with a long value.
 */
function Detail({
  label,
  children,
  stacked = false,
  className,
  testId,
  title,
}: {
  label: string;
  children: ReactNode;
  stacked?: boolean;
  className?: string;
  testId?: string;
  /** The whole text, where the table may cut the line at its end (K-469). */
  title?: string;
}) {
  return (
    <div
      className={cx(
        'flex max-w-full min-w-0',
        stacked
          ? 'flex-col gap-0.5 @2xl:flex-row @2xl:items-baseline @2xl:gap-2'
          : 'items-baseline gap-2',
        className,
      )}
      data-testid={testId}
    >
      <dt className="kicker shrink-0">{brandCase(label)}</dt>
      <dd className="min-w-0 text-xs text-fg-secondary @5xl:truncate" title={title}>
        {children}
      </dd>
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
    <>
      {run.agents.map((agent) => (
        // A name and its version wrap together on a card; in the table the line is cut as text.
        <span key={agent.id} className="mr-3 inline-block max-w-full @5xl:inline">
          <span className="text-fg-body">{agent.name}</span>
          {agent.version !== null ? (
            <span className="ml-1.5 font-mono text-fg-secondary">{agent.version}</span>
          ) : null}
        </span>
      ))}
      {current !== null ? <span>{t('runs.currentAgent', { agent: current })}</span> : null}
    </>
  );
}

/** The skill versions the run recorded when it started; never the skills as they are today. */
function Skills({ run }: { run: TestRun }) {
  if (run.skills.length === 0)
    return <span className="text-fg-muted">{t('runs.list.noSkills')}</span>;
  const rest = run.skills.length - SKILLS_SHOWN;
  return (
    // In the table the names share one line and the count of the rest keeps its place at the
    // end of it, so a line that is cut still says that there are more.
    <span className="@5xl:flex @5xl:items-baseline">
      <span className="@5xl:min-w-0 @5xl:truncate">
        {run.skills.slice(0, SKILLS_SHOWN).map((skill) => (
          <span
            key={`${skill.agentId ?? ''}/${skill.name}`}
            className="mr-4 inline-block max-w-full @5xl:inline"
          >
            <span className="break-all text-fg-body">{skill.name}</span>
            <span className="ml-1.5 font-mono text-fg-secondary">
              {skill.version !== null ? `${skill.version} · ` : ''}
              {t('runs.list.revision', { revision: skill.revision })}
            </span>
          </span>
        ))}
      </span>
      {rest > 0 ? (
        <span className="text-fg-muted @5xl:shrink-0">
          {t('runs.list.moreSkills', { count: rest })}
        </span>
      ) : null}
    </span>
  );
}

/**
 * The decision of a row: the server's verdict (`verdict`, the same value the report shows as
 * its overall verdict) with its first reason as the hover text, and beside it whose decision
 * it is. A server that does not send the verdict yet leaves the recorded result as the badge.
 * The result the run record holds is written on the row's line of details (`RecordedResult`).
 */
function Decision({ run }: { run: TestRunListItem }) {
  // K-390 (item 12): the run's one name; the recorded result is not written beside it.
  const partialPass = runPartialPass(run);
  return (
    <span className="flex flex-col items-start gap-0.5 @5xl:flex-row @5xl:flex-wrap @5xl:items-center @5xl:gap-x-2.5">
      {run.verdict === undefined ? (
        <ResultLabel result={run.result} partialPass={partialPass} />
      ) : (
        <span
          className="inline-flex"
          data-testid="run-verdict"
          data-verdict={run.verdict}
          data-reason-code={run.verdictReasonCode ?? ''}
          title={run.verdictReason ?? undefined}
        >
          <VerdictBadge verdict={run.verdict} partialPass={partialPass} />
        </span>
      )}
      <VerdictSourceLabel run={run} />
    </span>
  );
}

/**
 * The result the run record holds, which is what the result filter matches. Written only next
 * to a verdict (without one it is the row's badge) and not for a partial pass (K-390).
 */
function RecordedResult({ run }: { run: TestRunListItem }) {
  if (run.verdict === undefined || runPartialPass(run)) return null;
  return (
    <span
      className="max-w-full text-xs text-fg-secondary @5xl:shrink-0"
      data-testid="run-result"
      data-result={run.result ?? 'none'}
    >
      {t('runs.list.recordedResult', { result: t(resultInfo(run.result).labelKey) })}
    </span>
  );
}

/**
 * One run of `/runs`. Lifecycle and decision are two badges and never merged; the test counts
 * are the server's own (`run.counts`). A run that is still going opens on the live run screen,
 * a run that has ended opens on its report (`runOpenTarget`). The title keeps that link; an
 * ended run also has two actions, in this order: "Raporu aç" and "Koşuyu aç". Neither is a
 * filled button (a page has one at most, and this is a list of twenty rows): the first is the
 * bordered default, the second the quiet one.
 *
 * As a table the row is the title line, the facts under the head row, and two quiet lines of
 * what the run recorded; below the container width of 64rem the same parts stack as a card.
 */
export function RunRow({ run, online }: { run: TestRunListItem; online: boolean }) {
  // The server names the source run in the row itself; null when that run no longer exists.
  const sourceTitle = run.rerunOfTitle ?? null;
  const counts = resultCounts(run.counts);
  const target = runOpenTarget(run);
  return (
    <li
      // Dense: the facts keep their order in the document and still share one line of the grid.
      className={cx(listRowWide, 'grid-cols-1 @5xl:grid-flow-row-dense @5xl:gap-y-1', COLUMNS)}
      data-testid={`run-row-${run.id}`}
      data-state={run.state}
      data-result={run.result ?? 'none'}
      data-verdict={run.verdict ?? 'none'}
      data-opens={target.kind}
    >
      <div className="col-span-full flex min-w-0 flex-wrap items-center gap-x-3 gap-y-2 @5xl:flex-nowrap">
        {target.kind === 'report' ? (
          <Link
            to={target.to}
            params={{ runId: run.id }}
            className={listTitleWide}
            aria-label={t('runs.list.openReport', { title: run.title })}
            data-testid="run-link"
          >
            {run.title}
          </Link>
        ) : (
          <Link
            to={target.to}
            params={{ runId: run.id }}
            className={listTitleWide}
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
            className="shrink-0 rounded-xs font-mono text-xs text-brand-text underline underline-offset-2"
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
        <span className="ml-auto flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1.5">
          <span className="text-xs text-fg-muted" data-testid="run-opens">
            {t(target.kind === 'report' ? 'runs.list.opensReport' : 'runs.list.opensLive')}
          </span>
          {target.kind === 'report' ? (
            <>
              <Link
                to={target.to}
                params={{ runId: run.id }}
                className={`${buttonClass('secondary', 'sm')} pointer-coarse:h-10`}
                aria-label={t('runs.list.reportNamed', { title: run.title })}
                data-testid="run-report-link"
              >
                {t('runs.list.report')}
              </Link>
              <Link
                to="/runs/$runId"
                params={{ runId: run.id }}
                className={`${buttonClass('ghost', 'sm')} pointer-coarse:h-10`}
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
        <p className="col-span-full flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5 text-xs text-fg-secondary">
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

      {/* A grid of named facts on a card; in the table its cells are the row's own. */}
      <dl className="col-span-full grid grid-cols-2 gap-x-6 gap-y-3 pt-1.5 @2xl:grid-cols-4 @5xl:contents">
        <Fact label={t('runs.column.state')} className="@5xl:col-start-3">
          <RunStateLabel run={run} />
        </Fact>
        <Fact
          label={t(run.verdict === undefined ? 'runs.column.result' : 'runs.column.verdict')}
          className="@5xl:col-start-2"
        >
          <Decision run={run} />
        </Fact>
        <Fact label={t('runs.column.started')} className="@5xl:col-start-4">
          {run.startedAt === null ? (
            <span className="text-fg-muted">{t('runs.notStarted')}</span>
          ) : (
            <time dateTime={run.startedAt} data-testid="run-row-started">
              {formatDateTime(run.startedAt)}
            </time>
          )}
        </Fact>
        <Fact label={t('runs.column.duration')} className="@5xl:col-start-5">
          <RunDuration run={run} ticking={online} />
        </Fact>
        <Fact
          label={t('runs.column.tests')}
          className="col-span-full @5xl:col-span-1 @5xl:col-start-1"
          testId="run-row-tests"
        >
          <span className="flex flex-wrap items-center gap-x-3 gap-y-1">
            {/* As tall as the line the facts share in the table (see `Fact`). */}
            <span className="@5xl:inline-flex @5xl:min-h-5 @5xl:items-center">
              {t('runs.testCount', { count: run.counts.total })}
            </span>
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
        </Fact>
      </dl>

      {/* What the run recorded, as a line that wraps on a card. In the table the environment
          takes what its line has left and is cut at its end if that is not enough; the skill
          versions have the line below to themselves. */}
      <div className="col-span-full flex min-w-0 flex-wrap items-baseline gap-x-5 gap-y-1 pt-1.5 @5xl:gap-y-0.5 @5xl:pt-0">
        <RecordedResult run={run} />
        <dl className="contents">
          {run.owner ? (
            <Detail label={t('runs.column.owner')} testId="run-row-owner">
              {run.owner.name}
            </Detail>
          ) : null}
          <Detail label={t('runs.column.agent')} testId="run-row-agent">
            <Agents run={run} />
          </Detail>
          <Detail
            label={t('runs.column.environment')}
            className="@5xl:flex-1 @5xl:basis-64"
            testId="run-row-environment"
            title={`${run.environment.name} ${run.environment.baseUrl}`}
          >
            <span className="mr-2 text-fg-body">{run.environment.name}</span>
            <span className="mr-2 font-mono break-all">{run.environment.baseUrl}</span>
            <ProxyNote proxy={run.environment.proxy} className="@2xl:inline" />
          </Detail>
          <Detail
            label={t('runs.list.skills')}
            stacked
            className="basis-full"
            testId="run-row-skills"
          >
            <Skills run={run} />
          </Detail>
        </dl>
      </div>
    </li>
  );
}
