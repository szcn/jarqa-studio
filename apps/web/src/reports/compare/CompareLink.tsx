import { Link } from '@tanstack/react-router';
import { GitCompareArrows } from 'lucide-react';
import type { ReactNode } from 'react';
import { t } from '../../i18n';

export interface CompareLinkProps {
  /** The run the link is shown on. */
  runId: string;
  /** The run it is compared with (its source run, or one of its reruns). */
  otherId: string;
  /** Replaces the default text "Kaynak koşuyla karşılaştır". */
  children?: ReactNode;
  className?: string;
}

const link =
  'inline-flex items-center gap-1.5 rounded-xs text-sm text-brand-text underline underline-offset-2';

/**
 * A link to the comparison of two runs (`/runs/$runId/compare/$otherId`). The order of the two
 * ids does not matter: the comparison screen always reads the older run as "before".
 */
export function CompareLink({ runId, otherId, children, className }: CompareLinkProps) {
  return (
    <Link
      to="/runs/$runId/compare/$otherId"
      params={{ runId, otherId }}
      className={className ?? link}
      data-testid="compare-link"
      data-run-id={runId}
      data-other-id={otherId}
    >
      <GitCompareArrows className="size-3.5 shrink-0" aria-hidden="true" />
      {children ?? t('compare.link')}
    </Link>
  );
}
