import { Link, useParams } from '@tanstack/react-router';
import { ArrowLeft, GitCompareArrows } from 'lucide-react';
import { Notice } from '../../agents/parts';
import { ApiClientError } from '../../api/client';
import { useRunComparison, useRunSnapshot } from '../../api/rerun';
import { isOnline } from '../../connection/machine';
import { useConnection } from '../../connection/monitor';
import { Button, EmptyState, ErrorState, Skeleton } from '../../ds';
import { readFailureText } from '../../api/readFailure';
import { t } from '../../i18n';
import { RunComparisonView, SnapshotDiff } from '../../reports/compare';
import { isNotFound } from '../../runs/model';

const frame =
  'mx-auto flex w-full max-w-(--layout-page-w) flex-col gap-4 px-4 py-6 @2xl:px-8 @2xl:py-8';
const back =
  'inline-flex items-center gap-1.5 rounded-xs text-sm text-fg-secondary underline-offset-2 hover:text-fg hover:underline';

const isInvalid = (error: unknown) => error instanceof ApiClientError && error.status === 400;

/**
 * `/runs/$runId/compare/$otherId`: two runs side by side. On top what each run was started
 * with (environment, agent and skill versions as recorded); below every test in the server's
 * class: new failure, fixed, unchanged, not comparable. The older run is always "before",
 * whichever id the address names first. Reading this page writes nothing: both runs' records
 * stay as they are.
 */
export default function RunComparePage() {
  const { runId, otherId } = useParams({ strict: false });
  const a = runId ?? null;
  const b = otherId ?? null;
  const online = useConnection(isOnline);
  const query = useRunComparison(a, b);
  const comparison = query.data;
  const base = useRunSnapshot(comparison?.base.runId ?? null);
  const target = useRunSnapshot(comparison?.target.runId ?? null);
  const missing = query.isError && isNotFound(query.error);

  return (
    <div
      className={frame}
      data-testid="compare-page"
      data-base={comparison?.base.runId}
      data-target={comparison?.target.runId}
    >
      <nav aria-label={t('compare.nav')} className="flex flex-wrap items-center gap-x-4 gap-y-1">
        <Link to="/runs" className={back} data-testid="compare-back-runs">
          <ArrowLeft className="size-3.5" aria-hidden="true" />
          {t('run.backToRuns')}
        </Link>
        {a !== null && !missing ? (
          <Link
            to="/runs/$runId/report"
            params={{ runId: a }}
            className={back}
            data-testid="compare-back-report"
          >
            {t('compare.backToReport')}
          </Link>
        ) : null}
      </nav>
      <header className="flex min-w-0 flex-col gap-1">
        <p className="kicker">{t('compare.kicker')}</p>
        <h1 className="text-xl font-semibold text-pretty text-fg">{t('compare.title')}</h1>
        <p className="text-sm text-pretty text-fg-secondary">{t('compare.lead')}</p>
      </header>
      {online ? null : (
        <Notice tone="warning" testId="compare-offline">
          {t(comparison ? 'run.offline' : 'compare.offlineNoData')}
        </Notice>
      )}

      {comparison ? (
        <>
          <RunComparisonHeader />
          <SnapshotDiff
            base={base.data}
            target={target.data}
            loading={base.isPending || target.isPending}
            failed={base.isError || target.isError}
            error={base.error ?? target.error}
            onRetry={() => {
              if (base.isError) void base.refetch();
              if (target.isError) void target.refetch();
            }}
          />
          <RunComparisonView comparison={comparison} />
        </>
      ) : !online ? null : missing ? (
        <div
          className="flex justify-center rounded-md border border-line bg-panel px-4 py-10"
          data-testid="compare-missing"
        >
          <EmptyState
            icon={<GitCompareArrows aria-hidden="true" />}
            title={t('compare.missingTitle')}
            description={t('compare.missingBody')}
          />
        </div>
      ) : query.isError ? (
        <div className="rounded-md border border-line bg-panel p-4" data-testid="compare-error">
          <ErrorState
            compact
            title={t(isInvalid(query.error) ? 'compare.invalid' : 'compare.loadError')}
            description={readFailureText(query.error).summary}
            detail={readFailureText(query.error).detail ?? undefined}
            actions={
              isInvalid(query.error) ? undefined : (
                <Button size="sm" onClick={() => void query.refetch()}>
                  {t('common.retry')}
                </Button>
              )
            }
          />
        </div>
      ) : (
        <div
          className="flex flex-col gap-3 rounded-md border border-line bg-panel p-4"
          aria-busy="true"
          role="status"
          aria-label={t('compare.loading')}
          data-testid="compare-loading"
        >
          <Skeleton className="h-4 w-48" />
          <Skeleton className="h-3 w-80 max-w-full" />
          <Skeleton className="h-3 w-64 max-w-full" />
        </div>
      )}
    </div>
  );
}

/** Says once, above everything, that the comparison changes neither run. */
function RunComparisonHeader() {
  return (
    <p className="text-xs text-pretty text-fg-muted" data-testid="compare-readonly">
      {t('compare.readOnly')}
    </p>
  );
}
