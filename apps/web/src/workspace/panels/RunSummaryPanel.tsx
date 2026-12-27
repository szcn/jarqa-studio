import { ClipboardCheck } from 'lucide-react';
import { useCallback } from 'react';
import { useTestRun } from '../../api/runQueries';
import { toast } from '../../ds';
import { t } from '../../i18n';
import { isLiveState } from '../../runs/model';
import { RunSummary, type OpenPanel } from '../../runs/RunSummary';
import { openRunPanel } from '../../runs/workspace';
import type { WorkspacePanelProps } from '../registry';
import { usePanelWorkspace } from '../store';
import { runCoverage } from './context/coverage';
import { CoverageTable } from './context/CoverageTable';
import { PanelError, PanelLoading, PanelMessage, Section } from './parts';

/**
 * `run_summary` panel. Target: `runId`.
 *
 * The result of a run in the workspace (FAZ 5): the same summary the run screen has (lifecycle
 * and result apart, the server's counts, failed assertions with the way to them, evidence),
 * the requirement → test → expert → skill version table of what actually ran, and the place
 * the FAZ 6 report will be made from, shown as not available yet.
 */
export default function RunSummaryPanel({ panel }: WorkspacePanelProps) {
  const runId = panel.target.runId ?? null;
  const store = usePanelWorkspace();
  const detail = useTestRun(runId);
  const openPanel = useCallback<OpenPanel>(
    (kind, target) => {
      if (openRunPanel(store, kind, target) === null) {
        toast({ tone: 'warning', title: t('chat.parts.panelLimit') });
      }
    },
    [store],
  );

  if (runId === null) {
    return <PanelMessage icon={<ClipboardCheck aria-hidden="true" />} title={t('matrix.noRun')} />;
  }
  if (detail.data === undefined) {
    if (detail.isError) {
      return <PanelError error={detail.error} onRetry={() => void detail.refetch()} />;
    }
    return <PanelLoading />;
  }
  const { run, cases } = detail.data;
  const rows = runCoverage(run, cases);

  return (
    <div
      className="@container flex min-w-0 flex-col gap-5 p-4"
      data-testid="run-summary-panel"
      data-run-id={run.id}
      data-live={isLiveState(run.state) ? 'true' : 'false'}
    >
      <p className="min-w-0 text-base font-semibold break-words text-fg">{run.title}</p>
      <RunSummary run={run} openPanel={openPanel} />
      {rows.length === 0 ? null : (
        <Section title={t('context.coverage.runTitle')} count={rows.length}>
          <CoverageTable
            rows={rows}
            label={t('context.coverage.runTitle')}
            scenarioHeading={t('context.coverage.test')}
          />
          <p className="text-xs text-fg-muted">{t('context.coverage.runNote')}</p>
        </Section>
      )}
    </div>
  );
}
