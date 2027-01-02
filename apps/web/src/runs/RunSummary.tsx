import {
  isRunTerminal,
  runPartialPass,
  type TestRun,
  type WorkspacePanel,
  type WorkspacePanelKind,
} from '@studio/contracts';
import { Link } from '@tanstack/react-router';
import { Notice } from '../agents/parts';
import { readFailureText } from '../api/readFailure';
import { useRunAssertions, useRunSummary } from '../api/runQueries';
import { Badge, Button, buttonClass, Skeleton } from '../ds';
import { t } from '../i18n';
import { formatDuration } from '../lib/format';
import { formatBytes } from '../workspace/panels/evidence/shared';
import { resultCounts, summarizeAssertions, type AssertionCounts, isLiveState } from './model';
import {
  AgentVerdictNote,
  ProxyNote,
  ResultLabel,
  RunSection,
  RunStateLabel,
  VerdictSourceLabel,
} from './parts';
import { RunAppBuilds } from './RunAppBuilds';
import { TEST_RESULT } from './status';

export type OpenPanel = (kind: WorkspacePanelKind, target: WorkspacePanel['target']) => void;

const COUNT_KEYS = ['failed', 'error', 'inconclusive', 'passed'] as const;

/** "2 geçti · 1 başarısız" from measured counts; an empty group says "yok". */
function countText(counts: AssertionCounts): string {
  if (counts.total === 0) return t('run.summary.count.none');
  return COUNT_KEYS.filter((key) => counts[key] > 0)
    .map((key) => t(`run.summary.count.${key}`, { count: counts[key] }))
    .join(' · ');
}

/**
 * The result summary of a run. Lifecycle and result are two separate lines; test counts are
 * the server's, by result; assertions the server measured are counted apart from the model's
 * judgements; every failed assertion links to where it is shown. Steps, duration, the agents
 * that took part and the evidence counts are the server's own summary of the run
 * (`GET /api/test-runs/:id/summary`, the read model the report also uses): nothing is
 * counted here from lists, and nothing is filled in while it has not been read.
 */
export function RunSummary({ run, openPanel }: { run: TestRun; openPanel: OpenPanel }) {
  const assertions = useRunAssertions(run.id);
  const evidence = useRunSummary(run.id);
  const live = isLiveState(run.state);
  const partialPass = runPartialPass(run);
  const counts = resultCounts(run.counts);
  const summary = assertions.data ? summarizeAssertions(assertions.data) : null;
  const server = evidence.data ?? null;
  const files = server?.evidence ?? null;
  const missing = files?.missing ?? 0;
  const sensitive = files?.sensitive ?? 0;

  return (
    <RunSection title={t('run.summary.title')} testId="run-summary">
      {live ? (
        <p className="text-sm text-pretty text-fg-secondary" data-testid="run-summary-live">
          {t('run.summary.liveNote')}
        </p>
      ) : null}

      <dl className="grid grid-cols-1 gap-x-6 gap-y-3 @md:grid-cols-2">
        <div className="flex flex-col gap-1" data-testid="run-summary-lifecycle">
          <dt className="kicker">{t('run.lifecycle')}</dt>
          <dd>
            <RunStateLabel run={run} />
          </dd>
        </div>
        <div className="flex flex-col gap-1" data-testid="run-summary-result">
          <dt className="kicker">{t('run.result.label')}</dt>
          <dd className="flex flex-wrap items-center gap-2">
            <ResultLabel result={run.result} partialPass={partialPass} />
            <VerdictSourceLabel run={run} />
            {run.result === null ? (
              <span className="text-xs text-fg-secondary">
                {t(live ? 'run.resultHint.noneYet' : 'run.resultHint.notCompleted')}
              </span>
            ) : null}
          </dd>
        </div>
      </dl>
      <p className="text-xs text-pretty text-fg-muted">{t('run.summary.lifecycleNote')}</p>
      <AgentVerdictNote run={run} partialPass={partialPass} />
      <RunAppBuilds run={run} />

      {server === null ? null : (
        <dl
          className="grid grid-cols-1 gap-x-6 gap-y-3 @md:grid-cols-2"
          data-testid="run-summary-facts"
          data-final={server.final ? 'true' : 'false'}
        >
          <div className="flex min-w-0 flex-col gap-1" data-testid="run-summary-environment">
            <dt className="kicker">{t('run.summary.environment')}</dt>
            <dd className="min-w-0 text-sm break-words text-fg-body">
              {server.environmentName}
              <ProxyNote proxy={run.environment.proxy} />
            </dd>
          </div>
          <div className="flex flex-col gap-1" data-testid="run-summary-duration">
            <dt className="kicker">{t('run.summary.duration')}</dt>
            <dd className="text-sm text-fg-body">
              {server.durationMs === null
                ? t('run.summary.durationOpen')
                : formatDuration(server.durationMs)}
            </dd>
          </div>
          <div
            className="flex flex-col gap-1"
            data-testid="run-summary-steps"
            data-total={server.steps.total}
            data-failed={server.steps.failed}
          >
            <dt className="kicker">{t('run.summary.steps')}</dt>
            <dd className="text-sm text-fg-body">
              {server.steps.failed > 0
                ? t('run.summary.stepsFailed', {
                    total: server.steps.total,
                    failed: server.steps.failed,
                  })
                : t('run.summary.stepsCount', { total: server.steps.total })}
            </dd>
          </div>
          <div className="flex min-w-0 flex-col gap-1" data-testid="run-summary-agents">
            <dt className="kicker">{t('run.summary.agents')}</dt>
            <dd className="min-w-0 text-sm break-words text-fg-body">
              {server.agents.length === 0
                ? t('run.summary.agentsNone')
                : server.agents
                    .map((agent) =>
                      t('run.summary.agentWork', {
                        name: agent.name,
                        cases: agent.cases,
                        steps: agent.steps,
                      }),
                    )
                    .join(' · ')}
            </dd>
          </div>
        </dl>
      )}

      <div className="flex flex-col gap-2" data-testid="run-summary-counts">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="kicker">{t('run.summary.results')}</h3>
          {/* FAZ 8 §12: an ended run can be reviewed independently (the panel starts it). */}
          {isRunTerminal(run.state) ? (
            <span className="flex flex-wrap items-center gap-1">
              {/*
               * FAZ 5: the run's end shows its summary and opens no other tab by itself; the
               * report (FAZ 8 #426) is opened from here.
               */}
              <Button
                size="sm"
                variant="ghost"
                onClick={() => openPanel('report_viewer', { runId: run.id })}
                data-testid="run-summary-open-report"
              >
                {t('run.summary.openReportPanel')}
              </Button>
              <Button
                size="sm"
                variant="ghost"
                onClick={() => openPanel('review_findings', { runId: run.id })}
                data-testid="run-summary-open-review"
              >
                {t('run.summary.openReviewPanel')}
              </Button>
            </span>
          ) : null}
        </div>
        <ul className="flex flex-wrap gap-x-4 gap-y-2" aria-label={t('run.counts.label')}>
          <li className="flex items-center gap-1.5 text-sm text-fg-body" data-count="total">
            <span className="font-mono tabular-nums text-fg">{run.counts.total}</span>
            {t('run.counts.total')}
          </li>
          {counts.map(({ result, count }) => (
            <li
              key={result}
              className="flex items-center gap-1.5 text-sm text-fg-body"
              data-count={result}
            >
              <span className="font-mono tabular-nums text-fg">{count}</span>
              <Badge tone={TEST_RESULT[result].tone}>{t(TEST_RESULT[result].labelKey)}</Badge>
            </li>
          ))}
          {run.counts.open > 0 ? (
            <li className="flex items-center gap-1.5 text-sm text-fg-body" data-count="open">
              <span className="font-mono tabular-nums text-fg">{run.counts.open}</span>
              {t('run.counts.open')}
            </li>
          ) : null}
        </ul>
        {run.counts.total === 0 ? (
          <p className="text-sm text-fg-muted">{t('run.summary.noTests')}</p>
        ) : null}
      </div>

      <div className="flex flex-col gap-2" data-testid="run-summary-assertions">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="kicker">{t('run.summary.assertions')}</h3>
          <Button
            size="sm"
            variant="ghost"
            onClick={() => openPanel('test_matrix', { runId: run.id })}
            data-testid="run-summary-open-matrix"
          >
            {t('run.summary.openMatrixPanel')}
          </Button>
        </div>
        {summary === null ? (
          assertions.isError ? (
            <p role="alert" className="text-sm text-fg-body">
              {t('run.summary.assertionsError')} {readFailureText(assertions.error).summary}
            </p>
          ) : (
            <Skeleton className="h-3 w-64" aria-label={t('run.summary.assertionsLoading')} />
          )
        ) : summary.deterministic.total + summary.ai.total === 0 ? (
          <p className="text-sm text-fg-muted" data-testid="run-summary-no-assertions">
            {t('run.summary.noAssertions')}
          </p>
        ) : (
          <>
            <dl className="grid grid-cols-1 gap-x-6 gap-y-3 @md:grid-cols-2">
              <div className="flex flex-col gap-0.5" data-testid="run-summary-deterministic">
                <dt className="text-sm font-medium text-fg">{t('run.summary.deterministic')}</dt>
                <dd className="text-sm text-fg-body">{countText(summary.deterministic)}</dd>
                <dd className="text-xs text-fg-muted">{t('run.summary.deterministicHint')}</dd>
              </div>
              <div className="flex flex-col gap-0.5" data-testid="run-summary-ai">
                <dt className="flex items-center gap-2 text-sm font-medium text-fg">
                  {t('run.summary.ai')}
                  <Badge tone="ai" dot={false}>
                    {summary.ai.total}
                  </Badge>
                </dt>
                <dd className="text-sm text-fg-body">{countText(summary.ai)}</dd>
                <dd className="text-xs text-fg-muted">{t('run.summary.aiHint')}</dd>
              </div>
            </dl>
            <div className="flex flex-col gap-1.5">
              <h4 className="text-sm font-medium text-fg">{t('run.summary.failedAssertions')}</h4>
              {summary.failed.length === 0 ? (
                <p className="text-sm text-fg-muted" data-testid="run-summary-no-failed">
                  {t('run.summary.noFailedAssertions')}
                </p>
              ) : (
                <ul className="flex flex-col" data-testid="run-summary-failed">
                  {summary.failed.map((assertion) => (
                    <li
                      key={assertion.id}
                      data-testid={`run-failed-assertion-${assertion.id}`}
                      className="flex flex-col gap-1 border-b border-line-subtle py-2 first:pt-0 last:border-b-0 last:pb-0"
                    >
                      <button
                        type="button"
                        className="rounded-xs text-left text-sm text-pretty text-brand-text underline underline-offset-2"
                        aria-label={t('run.summary.openAssertionNamed', {
                          description: assertion.description,
                        })}
                        onClick={() =>
                          openPanel('test_matrix', { runId: run.id, caseId: assertion.caseId })
                        }
                        data-testid="run-failed-assertion-open"
                      >
                        {assertion.description}
                      </button>
                      {assertion.failureReason ? (
                        <p className="text-xs text-pretty text-fg-secondary">
                          {assertion.failureReason}
                        </p>
                      ) : null}
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-mono text-xs text-fg-muted">{assertion.type}</span>
                        {assertion.evidenceIds[0] !== undefined ? (
                          <Button
                            size="sm"
                            variant="ghost"
                            onClick={() =>
                              openPanel('evidence_viewer', {
                                runId: run.id,
                                evidenceId: assertion.evidenceIds[0],
                              })
                            }
                            data-testid="run-failed-assertion-evidence"
                          >
                            {t('run.summary.openEvidence')}
                          </Button>
                        ) : null}
                      </div>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </>
        )}
      </div>

      <div className="flex flex-col gap-2" data-testid="run-summary-evidence">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="kicker">{t('run.summary.evidence')}</h3>
          <Button
            size="sm"
            variant="ghost"
            onClick={() => openPanel('evidence_viewer', { runId: run.id })}
            data-testid="run-summary-open-evidence"
          >
            {t('run.summary.openEvidencePanel')}
          </Button>
        </div>
        {files === null ? (
          evidence.isError ? (
            <p role="alert" className="text-sm text-fg-body">
              {t('run.summary.evidenceError')} {readFailureText(evidence.error).summary}
            </p>
          ) : (
            <Skeleton className="h-3 w-40" aria-label={t('run.summary.evidenceLoading')} />
          )
        ) : files.total === 0 ? (
          <p className="text-sm text-fg-muted">{t('run.summary.evidenceNone')}</p>
        ) : (
          <p className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm text-fg-body">
            <span data-testid="run-evidence-count" data-count={files.total}>
              {t('run.summary.evidenceCount', { count: files.total })}
            </span>
            <span className="text-xs text-fg-secondary" data-testid="run-evidence-bytes">
              {formatBytes(files.totalBytes)}
            </span>
            {sensitive > 0 ? (
              <span className="text-xs text-fg-secondary" data-testid="run-evidence-sensitive">
                {t('run.summary.evidenceSensitive', { count: sensitive })}
              </span>
            ) : null}
            {missing > 0 ? (
              <span className="text-xs text-fg-secondary" data-testid="run-evidence-missing">
                {t('run.summary.evidenceMissing', { count: missing })}
              </span>
            ) : null}
          </p>
        )}
        {run.hasSensitiveEvidence ? (
          <Notice tone="warning" testId="run-sensitive">
            {t('runs.sensitive')}
          </Notice>
        ) : null}
      </div>

      {/*
        The report of this run (FAZ 6). It exists once the run has ended; while the run is live
        the place says so instead of offering a link that would show nothing final.
      */}
      <div
        className="flex flex-col gap-1.5"
        data-testid="run-summary-report"
        data-available={live ? 'false' : 'true'}
      >
        <h3 className="kicker">{t('report.kicker')}</h3>
        {live ? (
          <p className="text-xs text-pretty text-fg-secondary" data-testid="run-report-pending">
            {t('report.link.pending')}
          </p>
        ) : (
          <>
            <div className="flex flex-wrap items-center gap-2">
              <Link
                to="/runs/$runId/report"
                params={{ runId: run.id }}
                className={buttonClass('secondary', 'sm')}
                data-testid="run-report-open"
              >
                {t('report.link.open')}
              </Link>
            </div>
            <p className="text-xs text-pretty text-fg-secondary">{t('report.link.note')}</p>
          </>
        )}
      </div>

      <div className="flex flex-col gap-1.5" data-testid="run-summary-note">
        <h3 className="kicker">{t('run.summary.agentNote')}</h3>
        {run.summary ? (
          <>
            <p className="text-sm text-pretty whitespace-pre-line text-fg-body">{run.summary}</p>
            <p className="text-xs text-fg-muted">{t('run.summary.agentNoteHint')}</p>
          </>
        ) : (
          <p className="text-sm text-fg-muted">{t('run.summary.none')}</p>
        )}
      </div>
    </RunSection>
  );
}
