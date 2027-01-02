import type { RunRequestResult } from '@studio/contracts';
import { Link } from '@tanstack/react-router';
import { t } from '../i18n';
import { cx } from '../lib/cx';
import { reportLink, VerdictBadge } from '../reports/parts';

/**
 * K-462: what the whole request came to, said beside a run that alone would say something else:
 * it passed, but another run of the request did not, or part of what was asked was never tested.
 * The server decides when that is so; otherwise there is nothing here.
 */
export function RequestResult({
  request,
  className,
}: {
  request: RunRequestResult | null | undefined;
  className?: string;
}) {
  if (!request) return null;
  return (
    <p
      className={cx('min-w-0 text-pretty break-words text-fg-body', className)}
      data-testid="request-result"
      data-verdict={request.verdict}
    >
      <span className="text-fg-secondary">{t('run.wholeRequest.label')}</span>{' '}
      <VerdictBadge verdict={request.verdict} />
      {request.verdictReason !== null ? ` ${request.verdictReason}` : null}
      {request.run !== null ? (
        <>
          {' '}
          <span className="text-fg-secondary">{t('run.wholeRequest.by')}</span>{' '}
          <Link
            to="/runs/$runId/report"
            params={{ runId: request.run.id }}
            className={reportLink}
            data-testid="request-result-run"
          >
            {request.run.title}
          </Link>
        </>
      ) : null}
    </p>
  );
}
