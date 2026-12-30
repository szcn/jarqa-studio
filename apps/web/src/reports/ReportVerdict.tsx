import {
  reportPartialPass,
  type ReportMetric,
  type ReportWarning,
  type RunReport,
} from '@studio/contracts';
import { Notice } from '../agents/parts';
import { Badge } from '../ds';
import { t } from '../i18n';
import { AgentVerdictNote, ResultLabel, RunSection, VerdictSourceLabel } from '../runs/parts';
import { RESULT_ORDER, RUN_STATE, TEST_RESULT } from '../runs/status';
import { WARNING_TITLE, WARNING_TONE } from './labels';
import { CaseName, EvidenceLink, VerdictBadge } from './parts';

const box = 'flex min-w-0 flex-col gap-1.5 rounded-sm border border-line bg-canvas p-3';
const tile = 'flex min-w-0 flex-col gap-1.5 rounded-sm border border-line bg-canvas p-2.5';

function Warning({ warning }: { warning: ReportWarning }) {
  return (
    <Notice
      tone={WARNING_TONE[warning.code]}
      testId={`report-warning-${warning.code}`}
      title={t(WARNING_TITLE[warning.code])}
    >
      <p className="break-words">{warning.message}</p>
      {warning.caseId !== null ? (
        <p className="text-xs">
          <CaseName caseId={warning.caseId} />
        </p>
      ) : null}
      {warning.evidenceId !== null ? <EvidenceLink evidenceId={warning.evidenceId} /> : null}
    </Notice>
  );
}

/**
 * One metric exactly as the server sent it: what is counted, numerator / denominator and the
 * sentence that explains both. A metric without a denominator is a plain count. Nothing is
 * added up or divided here.
 */
function Metric({ metric }: { metric: ReportMetric }) {
  return (
    <li
      className={tile}
      data-testid={`report-metric-${metric.id}`}
      data-numerator={metric.numerator}
      data-denominator={metric.denominator ?? ''}
      data-unit={metric.unit}
    >
      <span className="text-sm font-medium break-words text-fg">{metric.label}</span>
      <span className="text-sm text-fg-body">
        <span className="font-mono text-base text-fg tabular-nums">{metric.numerator}</span>
        {metric.denominator !== null ? (
          <span className="font-mono tabular-nums"> / {metric.denominator}</span>
        ) : null}{' '}
        <span className="text-xs text-fg-secondary">{t(`report.metrics.unit.${metric.unit}`)}</span>
      </span>
      <span className="text-xs text-pretty break-words text-fg-secondary">
        {metric.explanation}
      </span>
    </li>
  );
}

/**
 * How the run ended and what was measured, as two separate boxes; then the result counts and
 * the metrics, each with its denominator and its explanation; then the server's warnings.
 * Verdict, reasons, counts and metrics are all the server's (`RunReport`); the screen words
 * the enumerations and never writes "all passed" by itself.
 */
export function ReportVerdict({ report }: { report: RunReport }) {
  const { technical, verdict, counts } = report;
  // #504: the recorded result's source; an older report without it was derived by the server.
  const source = {
    result: verdict.result,
    verdictSource: verdict.source ?? null,
    agentVerdict: verdict.agent ?? null,
  };
  const byAgent = source.verdictSource === 'agent';
  // K-390 (item 12): the run's one name; the recorded result is not written beside it.
  const partialPass = reportPartialPass(report);
  const cut = (['steps', 'assertions', 'evidence'] as const).filter(
    (part) => report.truncated[part],
  );

  return (
    <RunSection title={t('report.verdict.title')} testId="report-verdict">
      <div className="grid grid-cols-1 gap-3 @md:grid-cols-2">
        <div
          className={box}
          data-testid="report-technical"
          data-state={technical.state}
          data-ended-normally={technical.endedNormally ? 'true' : 'false'}
        >
          <h3 className="kicker">{t('report.verdict.technical')}</h3>
          <span className="self-start" data-testid="report-technical-state">
            <Badge tone={RUN_STATE[technical.state].tone}>
              {t(RUN_STATE[technical.state].labelKey)}
            </Badge>
          </span>
          <p className="text-xs text-pretty text-fg-secondary">
            {t(RUN_STATE[technical.state].hintKey)}
          </p>
          {technical.reason ? (
            <p className="text-sm break-words text-fg-body" data-testid="report-state-reason">
              <span className="text-fg-secondary">{t('report.verdict.reason')}: </span>
              {technical.reason}
            </p>
          ) : null}
        </div>
        <div className={box} data-testid="report-decision" data-verdict={verdict.overall}>
          <h3 className="kicker">{t('report.verdict.decision')}</h3>
          <span className="self-start" data-testid="report-verdict-overall">
            <VerdictBadge verdict={verdict.overall} partialPass={partialPass} />
          </span>
          <ul className="flex flex-col gap-1" data-testid="report-verdict-reasons">
            {verdict.reasons.map((reason, index) => (
              <li key={index} className="text-sm break-words text-fg-body" data-code={reason.code}>
                <span className="text-fg-secondary">
                  {t(`report.verdict.reasonCode.${reason.code}`)}:{' '}
                </span>
                {reason.message}
              </li>
            ))}
          </ul>
          <p className="flex flex-wrap items-center gap-1.5 text-xs text-fg-secondary">
            {partialPass ? null : (
              <>
                {t('report.verdict.recorded')}
                <ResultLabel result={verdict.result} />
              </>
            )}
            <VerdictSourceLabel run={source} />
          </p>
          <p className="text-xs text-pretty text-fg-muted">
            {t(byAgent ? 'run.resultHint.agent' : 'report.verdict.derived')}
          </p>
          <AgentVerdictNote run={source} partialPass={partialPass} />
        </div>
      </div>
      <p className="text-xs text-pretty text-fg-muted">{t('report.verdict.apartNote')}</p>

      <div className="flex flex-col gap-2" data-testid="report-counts" data-total={counts.total}>
        <h3 className="kicker">{t('report.counts.title')}</h3>
        <ul
          className="grid grid-cols-2 gap-2 @md:grid-cols-4"
          aria-label={t('report.counts.label')}
        >
          {RESULT_ORDER.map((result) => (
            <li
              key={result}
              className={tile}
              data-testid={`report-count-${result}`}
              data-count={counts[result]}
              data-total={counts.total}
            >
              <span className="self-start">
                <Badge tone={counts[result] > 0 ? TEST_RESULT[result].tone : 'neutral'}>
                  {t(TEST_RESULT[result].labelKey)}
                </Badge>
              </span>
              <span className="text-sm text-fg-body">
                <span className="font-mono text-base text-fg tabular-nums">{counts[result]}</span>
                <span className="font-mono tabular-nums">
                  {t('report.counts.of', { total: counts.total })}
                </span>
              </span>
            </li>
          ))}
          <li
            className={tile}
            data-testid="report-count-open"
            data-count={counts.open}
            data-total={counts.total}
          >
            <span className="self-start">
              <Badge tone={counts.open > 0 ? 'warning' : 'neutral'}>
                {t('report.counts.open')}
              </Badge>
            </span>
            <span className="text-sm text-fg-body">
              <span className="font-mono text-base text-fg tabular-nums">{counts.open}</span>
              <span className="font-mono tabular-nums">
                {t('report.counts.of', { total: counts.total })}
              </span>
            </span>
          </li>
        </ul>
        <p className="text-xs text-pretty text-fg-muted">{t('report.counts.note')}</p>
      </div>

      <div className="flex flex-col gap-2" data-testid="report-metrics">
        <h3 className="kicker">{t('report.metrics.title')}</h3>
        {report.metrics.length === 0 ? (
          <p className="text-sm text-fg-muted" data-testid="report-metrics-empty">
            {t('report.metrics.empty')}
          </p>
        ) : (
          <ul
            className="grid grid-cols-1 gap-2 @md:grid-cols-2 @3xl:grid-cols-3"
            aria-label={t('report.metrics.label')}
          >
            {report.metrics.map((metric) => (
              <Metric key={metric.id} metric={metric} />
            ))}
          </ul>
        )}
        <p className="text-xs text-pretty text-fg-muted">{t('report.metrics.note')}</p>
      </div>

      {report.warnings.length > 0 ? (
        <div className="flex flex-col gap-2" data-testid="report-warnings">
          <h3 className="kicker">{t('report.warning.title')}</h3>
          {report.warnings.map((warning, index) => (
            <Warning key={`${warning.code}-${index}`} warning={warning} />
          ))}
        </div>
      ) : null}
      {cut.length > 0 ? (
        <Notice tone="warning" testId="report-truncated">
          {t('report.verdict.truncated', {
            max: report.limits.maxItems,
            parts: cut.map((part) => t(`report.verdict.truncatedPart.${part}`)).join(', '),
          })}
        </Notice>
      ) : null}
    </RunSection>
  );
}
