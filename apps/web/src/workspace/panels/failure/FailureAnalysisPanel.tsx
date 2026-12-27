import type { Assertion } from '@studio/contracts';
import { Bug } from 'lucide-react';
import { useState } from 'react';
import { useRunAssertions, useRunEvidence, useRunSteps, useTestRun } from '../../../api/runQueries';
import { StatusIndicator } from '../../../ds';
import { t } from '../../../i18n';
import { cx } from '../../../lib/cx';
import { assertionInfo } from '../../../runs/status';
import type { WorkspacePanelProps } from '../../registry';
import { usePanelWorkspace } from '../../store';
import { FailureContext } from '../context/FailureContext';
import { showRunPanel } from '../evidence/shared';
import { PanelError, PanelLoading, PanelMessage } from '../parts';

const NO_ASSERTIONS: Assertion[] = [];
const notPassed = (assertion: Assertion) =>
  assertion.status === 'failed' || assertion.status === 'error';

function Failures({
  runId,
  caseId,
  stepId,
  assertionId,
}: {
  runId: string;
  caseId?: string;
  stepId?: string;
  assertionId?: string;
}) {
  const store = usePanelWorkspace();
  const detail = useTestRun(runId);
  const assertions = useRunAssertions(runId, caseId === undefined ? {} : { caseId });
  const evidence = useRunEvidence(runId);
  const steps = useRunSteps(runId);
  const [pickedId, setPickedId] = useState<string | null>(null);

  if (assertions.data === undefined) {
    if (assertions.isError) {
      return <PanelError error={assertions.error} onRetry={() => void assertions.refetch()} />;
    }
    return <PanelLoading />;
  }
  const failed = (assertions.data ?? NO_ASSERTIONS).filter(
    (assertion) => notPassed(assertion) && (stepId === undefined || assertion.stepId === stepId),
  );
  if (failed.length === 0) {
    return (
      <div data-testid="failure-none" className="h-full">
        <PanelMessage
          icon={<Bug aria-hidden="true" />}
          title={t('context.failure.noneTitle')}
          body={t(stepId === undefined ? 'context.failure.noneBody' : 'context.failure.noneStep')}
        />
      </div>
    );
  }
  // The user's pick, else the assertion the panel was pointed at, else the first one.
  const selected =
    failed.find((assertion) => assertion.id === pickedId) ??
    failed.find((assertion) => assertion.id === assertionId) ??
    failed[0]!;
  const caseTitle = (id: string) => detail.data?.cases.find((item) => item.id === id)?.title;

  return (
    <div
      className="flex min-w-0 flex-col gap-4 p-4"
      data-testid="failure-analysis"
      data-assertion-id={selected.id}
      data-step-id={selected.stepId ?? ''}
    >
      {failed.length > 1 ? (
        <ul
          aria-label={t('context.failure.list')}
          data-testid="failure-list"
          className="flex max-h-56 min-w-0 flex-col overflow-y-auto rounded-sm border border-line"
        >
          {failed.map((assertion) => {
            const current = assertion.id === selected.id;
            const status = assertionInfo(assertion);
            return (
              <li key={assertion.id} className="border-b border-line-subtle last:border-b-0">
                <button
                  type="button"
                  aria-current={current ? 'true' : undefined}
                  data-assertion={assertion.id}
                  onClick={() => setPickedId(assertion.id)}
                  className={cx(
                    'flex w-full min-w-0 flex-wrap items-center justify-between gap-x-3 gap-y-1 px-3 py-2 text-left transition-colors motion-fast hover:bg-hover focus-visible:-outline-offset-2',
                    current ? 'bg-raised' : 'bg-panel',
                  )}
                >
                  <span className="min-w-0 text-sm break-words text-fg">
                    {assertion.description}
                    {caseTitle(assertion.caseId) ? (
                      <span className="block text-xs text-fg-muted">
                        {caseTitle(assertion.caseId)}
                      </span>
                    ) : null}
                  </span>
                  <StatusIndicator tone={status.tone} label={t(status.labelKey)} />
                </button>
              </li>
            );
          })}
        </ul>
      ) : null}
      <FailureContext
        key={selected.id}
        assertion={selected}
        evidence={evidence.data}
        step={steps.data?.find((step) => step.id === selected.stepId)}
        onOpenEvidence={(item) =>
          showRunPanel(
            store,
            item.type === 'http_exchange' ? 'api_inspector' : 'evidence_viewer',
            runId,
            { evidenceId: item.id },
          )
        }
        onOpenStep={(id) => showRunPanel(store, 'execution_timeline', runId, { stepId: id })}
      />
    </div>
  );
}

/**
 * `failure_analysis` panel. Target: `runId`, optionally `caseId`, `stepId` and `assertionId`
 * (the failed assertion it opens on).
 *
 * The assertions of the run that did not pass (of that test, of that step), one at a time:
 * expected | actual | the evidence the SAME step recorded. Nothing is analysed here by a
 * model: the values and the reason are the server's record; the written failure report is
 * FAZ 6.
 */
export default function FailureAnalysisPanel({ panel }: WorkspacePanelProps) {
  const { runId, caseId, stepId, assertionId } = panel.target;
  if (runId === undefined) {
    return <PanelMessage icon={<Bug aria-hidden="true" />} title={t('matrix.noRun')} />;
  }
  return (
    <Failures
      key={`${runId}:${caseId ?? ''}:${stepId ?? ''}:${assertionId ?? ''}`}
      runId={runId}
      caseId={caseId}
      stepId={stepId}
      assertionId={assertionId}
    />
  );
}
