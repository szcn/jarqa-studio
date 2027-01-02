import { Badge } from '../../ds';
import { cx } from '../../lib/cx';
import { useRunJiraLink } from '../../api/jiraQueries';
import { t } from '../../i18n';
import { resolved, useReportLookup } from '../lookup';
import { CaseName, EvidenceList } from '../parts';
import { countByStatus, CRITERION_KIND, CRITERION_STATUS, orderedCriteria } from './model';
import { JiraText } from './ReportJiraSource';
import { brandCase } from '../../lib/brandCase';

const cell = 'px-2.5 py-2 align-top';
const head = 'kicker px-2.5 py-2 font-normal whitespace-nowrap';

/**
 * The linked issue's criteria as the run's requirements: each with where it comes from (the
 * issue's own text, an AI suggestion, an assumption — never merged), its status, its tests and
 * its evidence. The report and `GET /api/test-runs/:id/jira` use the same requirement set; a
 * criterion the run's plan left out arrives as `not_in_plan` and is named as that. Rendered
 * only for a run that carries a Jira key.
 */
export function ReportJiraCriteria({ runId, jiraKey }: { runId: string; jiraKey: string | null }) {
  const lookup = useReportLookup();
  const { data: link } = useRunJiraLink(jiraKey === null ? null : runId);
  if (jiraKey === null || link === undefined || link === null) return null;
  const criteria = orderedCriteria(link.traceability);
  const outside = countByStatus(link.traceability, 'not_in_plan');

  return (
    <div
      className="flex min-w-0 flex-col gap-2"
      data-testid="report-jira-criteria"
      data-issue={link.issueKey}
      data-not-in-plan={outside}
    >
      <h3 className="kicker">
        {brandCase(t('jira.report.criteriaTitle', { key: link.issueKey }))}
      </h3>
      {outside > 0 ? (
        <p className="text-sm text-pretty text-warning" data-testid="report-jira-not-in-plan">
          {t('jira.report.notInPlan', { count: outside })}
        </p>
      ) : null}
      {criteria.length === 0 ? (
        <p className="text-sm text-fg-muted" data-testid="report-jira-criteria-none">
          {t('jira.report.criteriaNone')}
        </p>
      ) : (
        <div
          className="overflow-x-auto rounded-md border border-line"
          tabIndex={0}
          role="group"
          aria-label={t('jira.report.criteriaTitle', { key: link.issueKey })}
        >
          <table className="w-full min-w-[42rem] border-collapse text-left text-sm">
            <caption className="sr-only">{t('jira.report.criteriaCaption')}</caption>
            <thead>
              <tr className="border-b border-line bg-panel">
                {/* B71-07: the result first, so a narrow screen sees it without scrolling. */}
                <th scope="col" className={head}>
                  {t('jira.report.col.status')}
                </th>
                <th scope="col" className={head}>
                  {t('jira.report.col.criterion')}
                </th>
                <th scope="col" className={head}>
                  {t('jira.report.col.tests')}
                </th>
                <th scope="col" className={head}>
                  {t('report.trace.evidence')}
                </th>
              </tr>
            </thead>
            <tbody>
              {criteria.map((criterion) => {
                const cases = resolved(criterion.caseIds, lookup.case);
                return (
                  <tr
                    key={criterion.criterionId}
                    className="border-b border-line-subtle transition-colors motion-fast last:border-b-0 hover:bg-hover"
                    data-testid={`report-jira-criterion-${criterion.criterionId}`}
                    data-status={criterion.status}
                    data-kind={criterion.kind}
                  >
                    <td className={cx(cell, 'whitespace-nowrap')}>
                      <Badge tone={CRITERION_STATUS[criterion.status].tone}>
                        {t(CRITERION_STATUS[criterion.status].labelKey)}
                      </Badge>
                    </td>
                    <td className={cell}>
                      <span className="flex min-w-0 flex-col gap-1">
                        <span className="flex min-w-0 flex-wrap items-center gap-1.5">
                          <span className="font-mono text-xs text-fg-muted">
                            {criterion.criterionId}
                          </span>
                          <Badge tone={CRITERION_KIND[criterion.kind].tone}>
                            {t(CRITERION_KIND[criterion.kind].labelKey)}
                          </Badge>
                        </span>
                        <JiraText>{criterion.text}</JiraText>
                        <span className="text-xs break-words text-fg-muted">
                          {t('jira.report.sourceField', { label: criterion.sourceLabel })}
                        </span>
                      </span>
                    </td>
                    <td className={cell}>
                      {cases.length === 0 && criterion.scenarioIds.length === 0 ? (
                        <span className="text-fg-muted">{t('report.trace.noScenario')}</span>
                      ) : (
                        <ul className="flex min-w-0 flex-col gap-1">
                          {criterion.scenarioIds.map((id) => (
                            <li key={`s-${id}`} className="font-mono text-xs text-fg-muted">
                              {id}
                            </li>
                          ))}
                          {cases.map((testCase) => (
                            <li key={testCase.id} className="min-w-0">
                              <CaseName caseId={testCase.id} />
                            </li>
                          ))}
                        </ul>
                      )}
                    </td>
                    <td className={cell}>
                      <EvidenceList
                        evidenceIds={criterion.evidenceIds}
                        emptyText={t('report.trace.noEvidence')}
                      />
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
