import type { ReportTraceability as Traceability, RunReport } from '@studio/contracts';
import { Fragment } from 'react';
import { Badge } from '../ds';
import { t } from '../i18n';
import { formatNumber } from '../lib/format';
import { CaseLabel, RunSection } from '../runs/parts';
import { assertionInfo } from '../runs/status';
import { ReportJiraCriteria } from './jira/ReportJiraCriteria';
import { REQUIREMENT_ORDER, REQUIREMENT_STATUS } from './labels';
import { resolved, useReportLookup } from './lookup';
import { CaseName, EvidenceList } from './parts';

const cell = 'px-2.5 py-2 align-top';
const head = 'kicker px-2.5 py-2 font-normal whitespace-nowrap';

type Requirement = Traceability['requirements'][number];

function RequirementRow({
  requirement,
  scenarios,
}: {
  requirement: Requirement;
  scenarios: Traceability['scenarios'];
}) {
  const lookup = useReportLookup();
  const cases = resolved(requirement.caseIds, lookup.case);
  const assertions = resolved(requirement.assertionIds, lookup.assertion);
  return (
    <tr
      data-testid={`report-trace-${requirement.id}`}
      data-status={requirement.status}
      className="border-b border-line-subtle transition-colors motion-fast last:border-b-0 hover:bg-hover"
    >
      <td className={cell}>
        <span className="font-mono text-xs text-fg-muted">{requirement.id} </span>
        <span className="break-words text-fg-body">{requirement.text}</span>
        {requirement.testable ? null : (
          <span className="mt-1 block">
            <Badge>{t('report.trace.notTestable')}</Badge>
          </span>
        )}
      </td>
      <td className={cell}>
        {requirement.scenarioIds.length === 0 && cases.length === 0 ? (
          <span className="text-fg-muted">{t('report.trace.noScenario')}</span>
        ) : (
          <ul className="flex min-w-0 flex-col gap-1.5">
            {requirement.scenarioIds.map((id) => (
              <li key={`s-${id}`} className="break-words text-fg-body" data-scenario={id}>
                <span className="font-mono text-xs text-fg-muted">{id} </span>
                {scenarios.find((scenario) => scenario.id === id)?.title ?? null}
              </li>
            ))}
            {cases.map((testCase) => (
              <li key={testCase.id} className="flex min-w-0 flex-wrap items-center gap-1.5">
                <span className="min-w-0 text-fg">
                  <CaseName caseId={testCase.id} />
                </span>
                <CaseLabel testCase={testCase} />
              </li>
            ))}
          </ul>
        )}
      </td>
      <td className={cell}>
        {assertions.length === 0 ? (
          <span className="text-fg-muted">{t('report.trace.noAssertion')}</span>
        ) : (
          <ul className="flex flex-col gap-1" data-testid="report-trace-assertions">
            {assertions.map((assertion) => {
              const info = assertionInfo(assertion);
              return (
                <li key={assertion.id} className="flex min-w-0 flex-wrap items-center gap-1.5">
                  <Badge tone={info.tone}>{t(info.labelKey)}</Badge>
                  <span className="min-w-0 text-xs break-words text-fg-secondary">
                    {assertion.description}
                  </span>
                </li>
              );
            })}
          </ul>
        )}
      </td>
      <td className={cell}>
        <EvidenceList
          evidenceIds={requirement.evidenceIds}
          emptyText={t('report.trace.noEvidence')}
        />
      </td>
    </tr>
  );
}

/**
 * Requirement → scenario → assertions → evidence, as a real table, grouped by the status the
 * server gave each requirement (verified, failed, executed but not verified, planned but not
 * run, not covered). Coverage is shown only when the server sent one: without recorded
 * acceptance criteria there is no percentage, and the server's reason is shown instead.
 */
export function ReportTraceability({ report }: { report: RunReport }) {
  const trace = report.traceability;
  const groups = REQUIREMENT_ORDER.map((status) => ({
    status,
    requirements: trace.requirements.filter((requirement) => requirement.status === status),
  })).filter((group) => group.requirements.length > 0);
  const { coverage } = trace;

  return (
    <RunSection
      title={t('report.trace.title')}
      kicker={t(`report.trace.source.${trace.source}`)}
      testId="report-trace"
    >
      {trace.note !== null ? (
        <p className="text-sm text-pretty text-fg-secondary" data-testid="report-trace-note">
          {trace.note}
        </p>
      ) : null}

      <div
        className="flex flex-col gap-1"
        data-testid="report-trace-coverage"
        data-available={coverage === null ? 'false' : 'true'}
      >
        <h3 className="kicker">{t('report.trace.coverage')}</h3>
        {coverage === null ? (
          <>
            <p className="text-sm text-fg-body" data-testid="report-trace-no-percent">
              {t('report.trace.noPercent')}
            </p>
            {trace.coverageReason !== null ? (
              <p className="text-xs text-pretty text-fg-secondary">{trace.coverageReason}</p>
            ) : null}
          </>
        ) : (
          <p
            className="text-sm text-fg-body"
            data-numerator={coverage.numerator}
            data-denominator={coverage.denominator}
          >
            {t('report.trace.coverageOf', {
              numerator: coverage.numerator,
              denominator: coverage.denominator,
            })}
            {coverage.denominator > 0 ? (
              <span className="text-fg-secondary" data-testid="report-trace-percent">
                {' '}
                {t('report.trace.coveragePercent', {
                  percent: formatNumber(
                    Math.round((coverage.numerator / coverage.denominator) * 100),
                  ),
                })}
              </span>
            ) : null}
          </p>
        )}
      </div>

      {/* FAZ 7: the linked issue's criteria, each with its source and status. */}
      <ReportJiraCriteria runId={report.run.id} jiraKey={report.run.jiraKey} />

      {trace.requirements.length === 0 ? (
        <p className="text-sm text-fg-muted" data-testid="report-trace-empty">
          {t('report.trace.empty')}
        </p>
      ) : (
        <div
          className="overflow-x-auto rounded-md border border-line"
          tabIndex={0}
          role="group"
          aria-label={t('report.trace.title')}
        >
          <table className="w-full min-w-[42rem] border-collapse text-left text-sm">
            <caption className="sr-only">{t('report.trace.caption')}</caption>
            <thead>
              <tr className="border-b border-line bg-panel">
                <th scope="col" className={head}>
                  {t('report.trace.requirement')}
                </th>
                <th scope="col" className={head}>
                  {t('report.trace.scenario')}
                </th>
                <th scope="col" className={head}>
                  {t('report.trace.assertions')}
                </th>
                <th scope="col" className={head}>
                  {t('report.trace.evidence')}
                </th>
              </tr>
            </thead>
            <tbody>
              {groups.map((group) => (
                <Fragment key={group.status}>
                  <tr
                    className="border-b border-line-subtle bg-canvas"
                    data-testid={`report-trace-group-${group.status}`}
                    data-count={group.requirements.length}
                  >
                    <th scope="colgroup" colSpan={4} className="px-2.5 py-1.5 text-left">
                      <span className="flex flex-wrap items-center gap-2">
                        <Badge tone={REQUIREMENT_STATUS[group.status].tone}>
                          {t(REQUIREMENT_STATUS[group.status].labelKey)}
                        </Badge>
                        <span className="text-xs font-normal text-fg-secondary">
                          {t('report.trace.groupCount', {
                            count: group.requirements.length,
                            total: trace.requirements.length,
                          })}
                        </span>
                      </span>
                    </th>
                  </tr>
                  {group.requirements.map((requirement) => (
                    <RequirementRow
                      key={requirement.id}
                      requirement={requirement}
                      scenarios={trace.scenarios}
                    />
                  ))}
                </Fragment>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {trace.scenarios.length > 0 ? (
        <div className="flex flex-col gap-1" data-testid="report-trace-scenarios">
          <h3 className="kicker">{t('report.trace.planned')}</h3>
          <ul className="flex flex-col gap-1">
            {trace.scenarios.map((scenario) => (
              <li
                key={scenario.id}
                className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-sm text-fg-body"
                data-scenario={scenario.id}
                data-status={scenario.status}
              >
                <span className="font-mono text-xs text-fg-muted">{scenario.id}</span>
                <span className="min-w-0 break-words">{scenario.title}</span>
                <Badge tone={scenario.status === 'executed' ? 'neutral' : 'warning'}>
                  {t(`report.trace.scenarioStatus.${scenario.status}`)}
                </Badge>
                {scenario.covers.length > 0 ? (
                  <span className="text-xs text-fg-muted">
                    {t('plan.covers', { ids: scenario.covers.join(', ') })}
                  </span>
                ) : null}
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {trace.unlinkedCaseIds.length > 0 ? (
        <div className="flex flex-col gap-1" data-testid="report-trace-unlinked">
          <h3 className="kicker">{t('report.trace.unlinked')}</h3>
          <ul className="flex flex-col gap-1 text-sm text-fg-body">
            {trace.unlinkedCaseIds.map((id) => (
              <li key={id}>
                <CaseName caseId={id} />
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {trace.unknownReferences.length > 0 ? (
        <div className="flex flex-col gap-1" data-testid="report-trace-unknown">
          <h3 className="kicker">{t('report.trace.unknownReferences')}</h3>
          <ul className="flex flex-col gap-1 text-sm text-fg-body">
            {trace.unknownReferences.map((reference, index) => (
              <li key={index} className="flex min-w-0 flex-wrap items-baseline gap-x-2">
                <span className="font-mono text-xs text-fg">{reference.reference}</span>
                <CaseName caseId={reference.caseId} />
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </RunSection>
  );
}
