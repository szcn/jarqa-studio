import { isRunTerminal, runPartialPass, type MessagePart } from '@studio/contracts';
import { Link } from '@tanstack/react-router';
import { ArrowRight, CirclePlay } from 'lucide-react';
import { ApiClientError } from '../../api/client';
import { useTestRun } from '../../api/runQueries';
import { buttonClass, Skeleton } from '../../ds';
import { t } from '../../i18n';
import { ResultLabel, RunStateLabel, VerdictSourceLabel } from '../../runs/parts';
import { RequestResult } from '../../runs/RequestResult';
import { partCardClass } from './DraftRefPart';

/**
 * The test run an answer started (`run.start`). The conversation shows that the run exists,
 * where it is and what was measured, read from the server and kept current by the run events,
 * and leads to the run screen, where it is watched and controlled. A run that has ended leads
 * to its report first ("Raporu aç"), and to the run screen second. Lifecycle and result stay
 * apart, as everywhere: a finished run without a result says "sonuç yok". K-462: where the
 * request it was opened for came to something else, that is said here too, as the chat list does.
 */
export function TestRunPart({ part }: { part: Extract<MessagePart, { type: 'test_run' }> }) {
  const { data, isError, error } = useTestRun(part.testRunId);
  const run = data?.run;
  const gone =
    error instanceof ApiClientError && (error.status === 404 || error.code === 'not_found');
  const ended = run !== undefined && isRunTerminal(run.state);

  return (
    <section
      className={partCardClass}
      aria-label={
        run
          ? t('chat.parts.testRun.titleNamed', { title: run.title })
          : t('chat.parts.testRun.title')
      }
      data-testid="test-run"
      data-run-id={part.testRunId}
      data-state={run?.state}
      data-result={run ? (run.result ?? 'none') : undefined}
    >
      <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-2">
        <CirclePlay className="size-4 shrink-0 text-fg-secondary" aria-hidden="true" />
        <div className="flex min-w-0 flex-1 basis-40 flex-col gap-1">
          <span className="text-xs font-medium text-fg-secondary">
            {t('chat.parts.testRun.title')}
          </span>
          {run ? (
            <>
              <span className="font-medium break-words text-fg" data-testid="test-run-title">
                {run.title}
              </span>
              <span className="flex flex-wrap items-center gap-x-3 gap-y-1">
                {/* A state that could not be read again may be old: it does not pulse. */}
                <RunStateLabel run={run} still={isError} />
                <ResultLabel result={run.result} partialPass={runPartialPass(run)} />
                <VerdictSourceLabel run={run} />
              </span>
              <RequestResult request={data.request} className="mt-1 text-sm" />
            </>
          ) : isError ? (
            <span className="text-xs text-fg-secondary" role="status" data-testid="test-run-error">
              {t(gone ? 'chat.parts.testRun.missing' : 'chat.parts.testRun.loadError')}
            </span>
          ) : (
            <span role="status" aria-label={t('chat.parts.testRun.loading')}>
              <Skeleton className="mt-1 h-3 w-32" />
            </span>
          )}
        </div>
        {gone ? null : (
          <span className="flex flex-wrap items-center gap-2">
            {ended ? (
              <Link
                to="/runs/$runId/report"
                params={{ runId: part.testRunId }}
                className={`${buttonClass('primary', 'sm')} pointer-coarse:h-10`}
                aria-label={t('chat.parts.testRun.reportNamed', { title: run.title })}
                data-testid="test-run-report"
              >
                {t('chat.parts.testRun.report')}
                <ArrowRight className="size-3.5" aria-hidden="true" />
              </Link>
            ) : null}
            <Link
              to="/runs/$runId"
              params={{ runId: part.testRunId }}
              className={`${buttonClass('secondary', 'sm')} pointer-coarse:h-10`}
              aria-label={
                run
                  ? t('chat.parts.testRun.openNamed', { title: run.title })
                  : t('chat.parts.testRun.open')
              }
              data-testid="test-run-open"
            >
              {t('chat.parts.testRun.open')}
              {ended ? null : <ArrowRight className="size-3.5" aria-hidden="true" />}
            </Link>
          </span>
        )}
      </div>
    </section>
  );
}
