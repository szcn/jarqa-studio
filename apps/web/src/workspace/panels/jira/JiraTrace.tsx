import type {
  Assertion,
  JiraCriterionTrace,
  TestCase,
  WorkspacePanelKind,
} from '@studio/contracts';
import { ChevronRight } from 'lucide-react';
import type { ReactNode } from 'react';
import { Badge, StatusIndicator, toast, type Tone } from '../../../ds';
import { t, type MessageKey } from '../../../i18n';
import { REQUIREMENT_STATUS } from '../../../reports/labels';
import { CaseLabel } from '../../../runs/parts';
import { assertionInfo } from '../../../runs/status';
import { openRunPanel } from '../../../runs/workspace';
import { usePanelWorkspace } from '../../store';
import { showRunPanel } from '../evidence/shared';
import { brandCase } from '../../../lib/brandCase';

/*
 * One criterion's way through a run, as one flow: criterion → scenario → test → step and
 * assertion → evidence. Every id comes from `GET /api/test-runs/:id/jira` (the same set the
 * report uses); titles and states are read from the run. Each link points an existing FAZ 4/5
 * panel at that test, step, assertion or evidence. Nothing is computed here.
 */

export type TraceStatus = JiraCriterionTrace['status'];

export function traceStatusInfo(status: TraceStatus): { tone: Tone; labelKey: MessageKey } {
  return status === 'not_in_plan'
    ? { tone: 'neutral', labelKey: 'jira.panel.trace.notInPlan' }
    : REQUIREMENT_STATUS[status];
}

export interface TraceLookup {
  runId: string;
  cases: ReadonlyMap<string, TestCase>;
  assertions: ReadonlyMap<string, Assertion>;
  /** Scenario titles of the conversation's plan, when it is known. */
  scenarioTitle: (id: string) => string | undefined;
}

const linkClass =
  'min-w-0 rounded-xs text-left text-sm break-words text-running underline decoration-line-strong underline-offset-2 hover:decoration-current';

function Stage({ label, children }: { label: string; children: ReactNode }) {
  return (
    <li className="flex min-w-0 items-start gap-1.5">
      <ChevronRight aria-hidden="true" className="mt-0.5 size-3.5 shrink-0 text-fg-muted" />
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <span className="kicker text-fg-muted">{brandCase(label)}</span>
        {children}
      </div>
    </li>
  );
}

/**
 * The panel a trace link opened replaces this one on screen, and the link with it: the focus
 * goes to the opened panel's tab (as when a tab is closed), not to nowhere. A frame later, once
 * the tab is drawn.
 */
function focusOpenedTab(panelId: string | null): void {
  if (panelId === null) return;
  requestAnimationFrame(() => {
    document
      .querySelector<HTMLElement>(`[role="tab"][data-tab-id="${CSS.escape(panelId)}"]`)
      ?.focus();
  });
}

function Missing({ children }: { children: ReactNode }) {
  return <span className="text-sm text-fg-muted">{children}</span>;
}

export function TraceChain({ trace, lookup }: { trace: JiraCriterionTrace; lookup: TraceLookup }) {
  const store = usePanelWorkspace();
  const { runId } = lookup;
  const show = (kind: WorkspacePanelKind, target: Parameters<typeof showRunPanel>[3]) =>
    focusOpenedTab(showRunPanel(store, kind, runId, target));
  const openAssertion = (assertion: Assertion) => {
    const failed = assertion.status === 'failed' || assertion.status === 'error';
    if (!failed) {
      show('test_matrix', { caseId: assertion.caseId });
      return;
    }
    const id = openRunPanel(store, 'failure_analysis', {
      runId,
      caseId: assertion.caseId,
      assertionId: assertion.id,
    });
    if (id === null) toast({ tone: 'warning', title: t('chat.parts.panelLimit') });
    focusOpenedTab(id);
  };

  return (
    <ol
      aria-label={t('jira.panel.trace.label', { id: trace.criterionId })}
      data-testid={`jira-trace-${trace.criterionId}`}
      data-status={trace.status}
      className="flex min-w-0 flex-col gap-2 border-t border-line-subtle pt-2"
    >
      <Stage label={t('jira.panel.trace.scenario')}>
        {trace.scenarioIds.length === 0 ? (
          <Missing>{t('jira.panel.trace.noScenario')}</Missing>
        ) : (
          <ul className="flex min-w-0 flex-col gap-1">
            {trace.scenarioIds.map((id) => (
              <li key={id} className="min-w-0 text-sm break-words text-fg-body">
                <span className="font-mono text-xs text-fg-muted">{id} </span>
                {lookup.scenarioTitle(id) ?? null}
              </li>
            ))}
          </ul>
        )}
      </Stage>

      <Stage label={t('jira.panel.trace.test')}>
        {trace.caseIds.length === 0 ? (
          <Missing>{t('jira.panel.trace.noTest')}</Missing>
        ) : (
          <ul className="flex min-w-0 flex-col gap-1">
            {trace.caseIds.map((caseId) => {
              const testCase = lookup.cases.get(caseId);
              return (
                <li key={caseId} className="flex min-w-0 flex-wrap items-center gap-2">
                  <button
                    type="button"
                    className={linkClass}
                    data-testid="jira-trace-case"
                    onClick={() => show('test_matrix', { caseId })}
                  >
                    {testCase?.title ?? t('jira.panel.trace.unknownTest')}
                  </button>
                  {testCase === undefined ? null : <CaseLabel testCase={testCase} />}
                </li>
              );
            })}
          </ul>
        )}
      </Stage>

      <Stage label={t('jira.panel.trace.step')}>
        {trace.assertionIds.length === 0 ? (
          <Missing>{t('jira.panel.trace.noAssertion')}</Missing>
        ) : (
          <ul className="flex min-w-0 flex-col gap-1.5">
            {trace.assertionIds.map((assertionId) => {
              const assertion = lookup.assertions.get(assertionId);
              if (assertion === undefined) {
                return (
                  <li key={assertionId} className="font-mono text-xs break-all text-fg-muted">
                    {assertionId}
                  </li>
                );
              }
              const info = assertionInfo(assertion);
              const stepId = assertion.stepId;
              return (
                <li key={assertionId} className="flex min-w-0 flex-wrap items-center gap-2">
                  <button
                    type="button"
                    className={linkClass}
                    data-testid="jira-trace-assertion"
                    onClick={() => openAssertion(assertion)}
                  >
                    {assertion.description}
                  </button>
                  <StatusIndicator tone={info.tone} label={t(info.labelKey)} />
                  {stepId === null ? null : (
                    <button
                      type="button"
                      className={linkClass}
                      data-testid="jira-trace-step"
                      onClick={() =>
                        show('execution_timeline', { caseId: assertion.caseId, stepId })
                      }
                    >
                      {t('jira.panel.trace.openStep')}
                    </button>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </Stage>

      <Stage label={t('jira.panel.trace.evidence')}>
        {trace.evidenceIds.length === 0 ? (
          <Missing>{t('jira.panel.trace.noEvidence')}</Missing>
        ) : (
          <ul className="flex min-w-0 flex-wrap gap-x-3 gap-y-1">
            {trace.evidenceIds.map((evidenceId, index) => (
              <li key={evidenceId}>
                <button
                  type="button"
                  className={linkClass}
                  data-testid="jira-trace-evidence"
                  onClick={() => show('evidence_viewer', { evidenceId })}
                >
                  {t('jira.panel.trace.evidenceN', { n: index + 1 })}
                </button>
              </li>
            ))}
          </ul>
        )}
      </Stage>
    </ol>
  );
}

export function TraceStatusBadge({ status }: { status: TraceStatus }) {
  const info = traceStatusInfo(status);
  return (
    <span data-testid="jira-trace-status" data-status={status}>
      <Badge tone={info.tone}>{t(info.labelKey)}</Badge>
    </span>
  );
}
