import type { ReportCase, ReportStep, RunReport } from '@studio/contracts';
import type { ReactNode } from 'react';
import { Info } from 'lucide-react';
import { Badge } from '../ds';
import { t } from '../i18n';
import { formatDuration } from '../lib/format';
import { CaseLabel, RunSection } from '../runs/parts';
import { ASSERTION_STATUS, STEP_STATUS } from '../runs/status';
import { formatMs, JsonValue } from '../workspace/panels/evidence/shared';
import { resolved, useReportLookup } from './lookup';
import { CaseName, CategoryBadge, EvidenceList, Exchange } from './parts';

/** One kind of content, with its own heading; says so when this run has none of it. */
function Part({
  title,
  testId,
  present,
  children,
}: {
  title: string;
  testId: string;
  present: boolean;
  children: ReactNode;
}) {
  return (
    <div
      className="flex min-w-0 flex-col gap-2"
      data-testid={testId}
      data-present={present ? 'true' : 'false'}
    >
      <h3 className="kicker">{title}</h3>
      {present ? children : <p className="text-sm text-fg-muted">{t('report.sections.absent')}</p>}
    </div>
  );
}

/**
 * Every test of the run with the class the server gave it and the server's own check flags:
 * its deterministic assertion counts and whether it has a required (deterministic) check at
 * all. Missing or insufficient evidence is named by the server's warnings, with the test.
 */
function CaseRow({ testCase }: { testCase: ReportCase }) {
  const { checks } = testCase;
  return (
    <li
      className="flex min-w-0 flex-col gap-1 border-b border-line-subtle py-2 last:border-b-0 last:pb-0"
      data-testid={`report-case-${testCase.id}`}
      data-kind={testCase.kind}
      data-category={testCase.category}
      data-result={testCase.result ?? 'none'}
    >
      <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
        <span className="min-w-0 text-sm font-medium text-fg">
          <CaseName caseId={testCase.id} />
        </span>
        <CaseLabel testCase={testCase} />
        <CategoryBadge category={testCase.category} />
        {testCase.retracted ? <Badge>{t('report.sections.retracted')}</Badge> : null}
        <span className="text-xs text-fg-muted">
          {t(`report.sections.caseKind.${testCase.kind}`)}
        </span>
        {testCase.durationMs !== null ? (
          <span className="text-xs text-fg-muted">{formatDuration(testCase.durationMs)}</span>
        ) : null}
      </div>
      <p className="text-sm break-words text-fg-body">
        <span className="text-fg-secondary">{t('report.sections.expected')}: </span>
        {testCase.expected}
      </p>
      {testCase.resultReason && testCase.result === 'passed' ? (
        // K-136: a pass that made up for a technical step failure says so, quietly.
        <p
          className="flex items-start gap-1.5 text-xs break-words text-fg-secondary"
          data-testid="report-case-pass-note"
        >
          <Info className="mt-0.5 size-3.5 shrink-0 text-warning" aria-hidden="true" />
          <span>
            <span className="font-medium">{t('run.cases.passNote')}: </span>
            {testCase.resultReason}
          </span>
        </p>
      ) : testCase.resultReason ? (
        <p className="text-sm break-words text-fg-body">
          <span className="text-fg-secondary">{t('run.cases.resultReason')}: </span>
          {testCase.resultReason}
        </p>
      ) : null}
      <p
        className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-fg-secondary"
        data-testid="report-case-checks"
        data-required={checks.hasRequiredCheck ? 'true' : 'false'}
        data-evidence-linked={checks.evidenceLinked ? 'true' : 'false'}
        data-evidence-available={checks.evidenceAvailable ? 'true' : 'false'}
      >
        <span>
          {t('report.sections.checks', {
            passed: checks.passed,
            failed: checks.failed,
            error: checks.error,
            total: checks.deterministic,
          })}
        </span>
        {checks.aiJudgements > 0 ? (
          <span>{t('report.sections.aiJudgements', { count: checks.aiJudgements })}</span>
        ) : null}
        {checks.hasRequiredCheck ? null : (
          <Badge tone="warning">{t('report.sections.noRequiredCheck')}</Badge>
        )}
        {testCase.hasSideEffects ? <Badge>{t('report.sections.sideEffects')}</Badge> : null}
      </p>
    </li>
  );
}

function Step({ step }: { step: ReportStep }) {
  const status = STEP_STATUS[step.status];
  return (
    <li
      className="flex min-w-0 flex-col gap-1.5 border-b border-line-subtle py-2 last:border-b-0 last:pb-0"
      data-testid={`report-step-${step.id}`}
      data-status={step.status}
      data-kind={step.kind}
    >
      <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
        <span className="font-mono text-xs text-fg-muted">{step.index + 1}</span>
        <span className="min-w-0 text-sm break-words text-fg">{step.title}</span>
        <span className="font-mono text-xs text-fg-muted" lang="en">
          {step.tool}
        </span>
        <Badge tone={status.tone}>{t(status.labelKey)}</Badge>
        {step.brittle ? <Badge tone="warning">{t('report.sections.brittle')}</Badge> : null}
        {step.durationMs !== null ? (
          <span className="text-xs text-fg-muted">{formatMs(step.durationMs)}</span>
        ) : null}
      </div>
      {step.error ? (
        <p className="text-sm break-words text-fg-body" data-testid="report-step-error">
          <span className="text-fg-secondary">{t('report.sections.technicalError')}: </span>
          {step.error}
        </p>
      ) : null}
      {step.evidenceIds.length > 0 ? <EvidenceList evidenceIds={step.evidenceIds} /> : null}
    </li>
  );
}

/** The recorded steps of one UI test, folded away until asked for. */
function UiCase({ testCase, steps }: { testCase: ReportCase; steps: readonly ReportStep[] }) {
  return (
    <details
      className="group min-w-0 rounded-sm border border-line bg-canvas"
      data-testid={`report-ui-case-${testCase.id}`}
    >
      <summary className="flex cursor-pointer flex-wrap items-center gap-x-2 gap-y-1 px-3 py-2 text-sm">
        <span className="min-w-0 flex-1 basis-40 font-medium text-fg">
          <CaseName caseId={testCase.id} />
        </span>
        <CaseLabel testCase={testCase} />
        <span className="text-xs text-fg-secondary">
          {t('report.sections.stepCount', { count: steps.length })}
        </span>
      </summary>
      <div className="flex min-w-0 flex-col gap-2 border-t border-line-subtle px-3 py-2.5">
        {steps.length === 0 ? (
          <p className="text-sm text-fg-muted">{t('report.sections.noSteps')}</p>
        ) : (
          <ol className="flex min-w-0 flex-col">
            {steps.map((step) => (
              <Step key={step.id} step={step} />
            ))}
          </ol>
        )}
      </div>
    </details>
  );
}

/**
 * The run by what it exercised, as the server grouped it (`RunReport.sections`). UI: the steps
 * with their screenshots. API: the masked exchanges and the contract differences. Mixed: the
 * UI/API consistency comparisons. A kind this run does not have says "not in this run".
 */
export function ReportSections({ report }: { report: RunReport }) {
  const lookup = useReportLookup();
  const { ui, api, mixed } = report.sections;
  const uiSteps = ui === null ? [] : resolved(ui.stepIds, lookup.step);

  return (
    <RunSection
      title={t('report.sections.title')}
      kicker={t(`report.sections.kindOf.${report.run.kind}`)}
      testId="report-sections"
    >
      <div className="flex min-w-0 flex-col gap-2" data-testid="report-cases">
        <h3 className="kicker">
          {t('report.sections.cases')} · {t('runs.testCount', { count: report.counts.total })}
        </h3>
        {report.cases.length === 0 ? (
          <p className="text-sm text-fg-muted" data-testid="report-sections-empty">
            {t('report.sections.empty')}
          </p>
        ) : (
          <ul className="flex min-w-0 flex-col">
            {report.cases.map((testCase) => (
              <CaseRow key={testCase.id} testCase={testCase} />
            ))}
          </ul>
        )}
      </div>

      <Part title={t('report.sections.kind.ui')} testId="report-section-ui" present={ui !== null}>
        {ui === null ? null : (
          <>
            <p className="text-xs text-pretty text-fg-muted">{t('report.sections.kindNote.ui')}</p>
            {resolved(ui.caseIds, lookup.case).map((testCase) => (
              <UiCase
                key={testCase.id}
                testCase={testCase}
                steps={uiSteps.filter((step) => step.caseId === testCase.id)}
              />
            ))}
            <div className="flex flex-col gap-1" data-testid="report-screenshots">
              <h4 className="text-sm font-medium text-fg">{t('report.sections.screenshots')}</h4>
              <EvidenceList
                evidenceIds={ui.screenshotIds}
                emptyText={t('report.sections.screenshotsNone')}
              />
            </div>
          </>
        )}
      </Part>

      <Part
        title={t('report.sections.kind.api')}
        testId="report-section-api"
        present={api !== null}
      >
        {api === null ? null : (
          <>
            <p className="text-xs text-pretty text-fg-muted">{t('report.sections.kindNote.api')}</p>
            {api.exchanges.length === 0 ? (
              <p className="text-sm text-fg-muted">{t('report.sections.exchangesNone')}</p>
            ) : (
              <ul className="flex min-w-0 flex-col" data-testid="report-exchanges">
                {api.exchanges.map((exchange) => (
                  <Exchange key={exchange.evidenceId} exchange={exchange} />
                ))}
              </ul>
            )}
            <div
              className="flex flex-col gap-1"
              data-testid="report-contract-diff"
              data-checked={api.contractChecked ? 'true' : 'false'}
              data-count={api.contractDifferences.length}
            >
              <h4 className="text-sm font-medium text-fg">{t('report.sections.contract')}</h4>
              {!api.contractChecked ? (
                <p className="text-sm text-fg-body">{t('report.sections.contractNotChecked')}</p>
              ) : api.contractDifferences.length === 0 ? (
                <p className="text-sm text-fg-muted">{t('report.sections.contractNoDifference')}</p>
              ) : (
                <ul className="flex flex-col gap-2">
                  {api.contractDifferences.map((difference) => (
                    <li
                      key={difference.assertionId}
                      className="flex min-w-0 flex-col gap-1 rounded-sm border border-line bg-canvas p-2.5"
                      data-assertion={difference.assertionId}
                      data-status={difference.status}
                    >
                      <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                        <Badge tone={ASSERTION_STATUS[difference.status].tone}>
                          {t(ASSERTION_STATUS[difference.status].labelKey)}
                        </Badge>
                        <span className="min-w-0 text-sm break-words text-fg">
                          {difference.description}
                        </span>
                        <span className="font-mono text-xs text-fg-muted">{difference.type}</span>
                      </div>
                      <p className="text-xs text-fg-secondary">
                        <CaseName caseId={difference.caseId} />
                      </p>
                      {(difference.operation !== null && difference.operation !== undefined) ||
                      (difference.method !== null && difference.method !== undefined) ||
                      (difference.responseStatus !== null &&
                        difference.responseStatus !== undefined) ? (
                        <p
                          className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5 text-xs text-fg-secondary"
                          data-testid="report-contract-where"
                        >
                          <span className="min-w-0 font-mono break-all text-fg" lang="en">
                            {difference.operation ??
                              [difference.method, difference.path ?? difference.url]
                                .filter((part) => part !== null && part !== undefined)
                                .join(' ')}
                          </span>
                          {difference.responseStatus !== null &&
                          difference.responseStatus !== undefined ? (
                            <span>
                              {t('report.api.status', { status: difference.responseStatus })}
                            </span>
                          ) : null}
                        </p>
                      ) : null}
                      {difference.difference !== null ? (
                        <p className="text-sm break-words whitespace-pre-line text-fg-body">
                          {difference.difference}
                        </p>
                      ) : null}
                      {difference.errors !== undefined && difference.errors.length > 0 ? (
                        <div className="max-w-full overflow-x-auto">
                          <table
                            className="w-full border-collapse text-left text-xs"
                            data-testid="report-contract-errors"
                          >
                            <caption className="sr-only">
                              {t('report.sections.contractErrors')}
                            </caption>
                            <thead>
                              <tr className="border-b border-line text-fg-secondary">
                                <th scope="col" className="py-1 pr-3 font-medium">
                                  {t('report.sections.contractLocation')}
                                </th>
                                <th scope="col" className="py-1 font-medium">
                                  {t('report.sections.contractMessage')}
                                </th>
                              </tr>
                            </thead>
                            <tbody>
                              {difference.errors.map((error, index) => (
                                <tr key={index} className="border-b border-line-subtle align-top">
                                  <td className="py-1 pr-3 font-mono break-all text-fg" lang="en">
                                    {error.location}
                                  </td>
                                  <td className="py-1 break-words text-fg-body">{error.message}</td>
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        </div>
                      ) : null}
                      {difference.expected !== undefined || difference.actual !== undefined ? (
                        <dl className="grid min-w-0 grid-cols-1 gap-2 @md:grid-cols-2">
                          {(['expected', 'actual'] as const).map((side) =>
                            difference[side] === undefined ? null : (
                              <div key={side} className="flex min-w-0 flex-col gap-0.5">
                                <dt className="text-xs text-fg-secondary">
                                  {t(`report.failure.${side}`)}
                                </dt>
                                <dd
                                  className="max-h-32 min-w-0 overflow-auto font-mono text-xs break-words whitespace-pre-wrap text-fg-body"
                                  data-testid={`report-contract-${side}`}
                                >
                                  {typeof difference[side] === 'string'
                                    ? (difference[side] as string)
                                    : JSON.stringify(difference[side], null, 1)}
                                </dd>
                              </div>
                            ),
                          )}
                        </dl>
                      ) : null}
                      <EvidenceList evidenceIds={difference.evidenceIds} />
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </>
        )}
      </Part>

      <Part
        title={t('report.sections.kind.mixed')}
        testId="report-consistency"
        present={mixed !== null}
      >
        {mixed === null ? null : mixed.comparisons.length === 0 ? (
          <p className="text-sm text-fg-muted">{t('report.sections.comparisonsNone')}</p>
        ) : (
          <ul className="flex flex-col gap-2">
            {mixed.comparisons.map((comparison) => (
              <li
                key={comparison.assertionId}
                className="flex min-w-0 flex-col gap-1.5 rounded-sm border border-line bg-canvas p-2.5"
                data-assertion={comparison.assertionId}
                data-status={comparison.status}
              >
                <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                  <Badge tone={ASSERTION_STATUS[comparison.status].tone}>
                    {t(ASSERTION_STATUS[comparison.status].labelKey)}
                  </Badge>
                  <span className="min-w-0 text-sm break-words text-fg">
                    {comparison.description}
                  </span>
                  <span className="font-mono text-xs text-fg-muted">{comparison.match}</span>
                </div>
                <p className="text-xs text-fg-secondary">
                  <CaseName caseId={comparison.caseId} />
                </p>
                <dl className="grid grid-cols-1 gap-2 @md:grid-cols-2">
                  <div className="min-w-0">
                    <dt className="text-xs text-fg-secondary">{t('report.sections.uiValue')}</dt>
                    <dd>
                      <JsonValue value={comparison.uiValue} />
                    </dd>
                  </div>
                  <div className="min-w-0">
                    <dt className="text-xs text-fg-secondary">{t('report.sections.apiValue')}</dt>
                    <dd>
                      <JsonValue value={comparison.apiValue} />
                    </dd>
                  </div>
                </dl>
                {comparison.reason !== null ? (
                  <p className="text-sm break-words text-fg-body">{comparison.reason}</p>
                ) : null}
                <EvidenceList evidenceIds={comparison.evidenceIds} />
              </li>
            ))}
          </ul>
        )}
      </Part>
    </RunSection>
  );
}
