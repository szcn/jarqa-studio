import { Link } from '@tanstack/react-router';
import type { ReactNode } from 'react';
import { openRunPanel, seedRunPanels } from '../../runs/workspace';
import { runWorkspace } from '../../workspace/store';
import { evidenceHash, evidencePanelTarget, type ReportEvidenceTarget } from './target';

export const evidenceLinkClass =
  'min-w-0 rounded-xs text-left text-brand-text underline underline-offset-2 break-words';

/**
 * "Koşu ekranında aç": the run screen (`/runs/$runId`) with its evidence viewer already on this
 * evidence. The workspace is seeded for the run first, so the run screen finds the panel as the
 * link left it; the address carries the same ids.
 */
export function RunEvidenceLink({
  target,
  children,
  className,
  label,
  testId = 'report-evidence-open-run',
  onNavigate,
}: {
  target: ReportEvidenceTarget;
  children: ReactNode;
  className?: string;
  label?: string;
  testId?: string;
  onNavigate?: () => void;
}) {
  return (
    <Link
      to="/runs/$runId"
      params={{ runId: target.runId }}
      hash={evidenceHash(target)}
      className={className ?? evidenceLinkClass}
      aria-label={label}
      data-testid={testId}
      data-run-id={target.runId}
      data-evidence-id={target.evidenceId}
      data-case-id={target.caseId ?? ''}
      data-step-id={target.stepId ?? ''}
      onClick={() => {
        seedRunPanels(runWorkspace, target.runId);
        openRunPanel(runWorkspace, 'evidence_viewer', evidencePanelTarget(target));
        onNavigate?.();
      }}
    >
      {children}
    </Link>
  );
}
