import { RotateCcw } from 'lucide-react';
import { useState } from 'react';
import { Button, type ButtonSize, type ButtonVariant } from '../../ds';
import { t } from '../../i18n';
import { RerunDialog, type RerunOrigin } from './RerunDialog';

export interface RerunButtonProps {
  runId: string;
  /** Rerun exactly these tests; without it the dialog offers "all" or "the failed ones". */
  caseIds?: readonly string[];
  from?: RerunOrigin;
  size?: ButtonSize;
  variant?: ButtonVariant;
  /** Replaces the default label (e.g. a row that names its test). */
  label?: string;
  ariaLabel?: string;
}

/** Opens the rerun dialog for a run (or for some of its tests). Starts nothing by itself. */
export function RerunButton({
  runId,
  caseIds,
  from = 'run',
  size = 'sm',
  variant = 'secondary',
  label,
  ariaLabel,
}: RerunButtonProps) {
  const [open, setOpen] = useState(false);
  const count = caseIds?.length ?? 0;
  return (
    <>
      <Button
        size={size}
        variant={variant}
        icon={<RotateCcw className="size-3.5" aria-hidden="true" />}
        aria-label={ariaLabel}
        aria-haspopup="dialog"
        onClick={() => setOpen(true)}
        data-testid="rerun-open"
        data-from={from}
        data-run-id={runId}
      >
        {label ??
          (count === 0
            ? t('rerun.open')
            : count === 1
              ? t('rerun.openCase')
              : t('rerun.openCases', { count }))}
      </Button>
      <RerunDialog runId={runId} caseIds={caseIds} from={from} open={open} onOpenChange={setOpen} />
    </>
  );
}
