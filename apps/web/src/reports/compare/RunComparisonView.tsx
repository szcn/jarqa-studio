import type { ComparisonSide, RunComparison } from '@studio/contracts';
import { Link } from '@tanstack/react-router';
import { Badge } from '../../ds';
import { t } from '../../i18n';
import { formatDateTime } from '../../lib/format';
import { resultCounts } from '../../runs/model';
import { ResultLabel, RunSection, RunStateLabel } from '../../runs/parts';
import { RerunButton } from '../../runs/rerun';
import { TEST_RESULT } from '../../runs/status';
import { openRunPanel, seedRunPanels } from '../../runs/workspace';
import { runWorkspace } from '../../workspace/store';
import { CASE_CATEGORY, VERDICT } from '../labels';
import { CLASS_ORDER, CLASS_TONE, groupItems, type ComparisonItem } from './model';

const link = 'rounded-xs text-brand-text underline underline-offset-2';
type RunSide = RunComparison['base'];

/** One of the two runs: what it is, how it ended (technical) and what was decided (verdict). */
function RunCard({ side, role }: { side: RunSide; role: 'base' | 'target' }) {
  const counts = resultCounts(side.counts);
  return (
    <section
      className="flex min-w-0 flex-col gap-2 rounded-md border border-line bg-panel p-4"
      aria-label={t(`compare.${role}`)}
      data-testid={`compare-run-${role}`}
      data-run-id={side.runId}
      data-verdict={side.verdict}
    >
      <p className="kicker">{t(`compare.${role}`)}</p>
      <h2 className="text-sm font-semibold text-pretty break-words text-fg">{side.title}</h2>
      <p className="font-mono text-xs break-all text-fg-muted">{side.runId}</p>
      <p className="text-xs text-fg-secondary">{formatDateTime(side.createdAt)}</p>
      <dl className="flex flex-col gap-1.5">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <dt className="text-xs text-fg-secondary">{t('compare.run.technical')}</dt>
          <dd>
            <RunStateLabel run={{ state: side.state, pausePending: false }} still />
          </dd>
        </div>
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <dt className="text-xs text-fg-secondary">{t('compare.run.verdict')}</dt>
          <dd className="text-sm font-medium text-fg" data-testid="compare-run-verdict">
            {t(VERDICT[side.verdict].labelKey)}
          </dd>
        </div>
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <dt className="text-xs text-fg-secondary">
            {t('compare.run.tests', { total: side.counts.total })}
          </dt>
          <dd className="flex flex-wrap gap-x-2 gap-y-1 text-xs text-fg-body">
            {counts.length === 0
              ? t('compare.run.noResults')
              : counts.map(({ result, count }) => (
                  <span key={result} data-result={result}>
                    {t(TEST_RESULT[result].labelKey)}: {count}
                  </span>
                ))}
          </dd>
        </div>
      </dl>
      <p className="flex flex-wrap gap-x-3 gap-y-1 text-sm">
        <Link
          to="/runs/$runId/report"
          params={{ runId: side.runId }}
          className={link}
          data-testid={`compare-open-report-${role}`}
        >
          {t('compare.run.openReport')}
        </Link>
        <Link
          to="/runs/$runId"
          params={{ runId: side.runId }}
          className={link}
          data-testid={`compare-open-run-${role}`}
        >
          {t('compare.run.openRun')}
        </Link>
      </p>
    </section>
  );
}

/** One run's record of a test: result, why, and links to the evidence the server names. */
function Side({
  runId,
  side,
  role,
}: {
  runId: string;
  side: ComparisonSide | null;
  role: 'base' | 'target';
}) {
  const open = (kind: 'evidence_viewer' | 'test_matrix', target: Record<string, string>) => () => {
    seedRunPanels(runWorkspace, runId);
    openRunPanel(runWorkspace, kind, { runId, ...target });
  };
  return (
    <div
      className="flex min-w-0 flex-col gap-1.5"
      data-testid={`compare-side-${role}`}
      data-result={side?.result ?? 'none'}
      data-case-id={side?.caseId}
    >
      <p className="kicker">{t(`compare.${role}`)}</p>
      {side === null ? (
        <p className="text-sm text-fg-muted">{t('compare.item.absent')}</p>
      ) : (
        <>
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <ResultLabel result={side.result} />
            <span className="text-xs text-fg-secondary" data-category={side.category}>
              {t(CASE_CATEGORY[side.category].labelKey)}
            </span>
          </div>
          {side.resultReason !== null ? (
            <p className="text-sm text-pretty break-words text-fg-body">{side.resultReason}</p>
          ) : null}
          <ul className="flex flex-wrap gap-x-3 gap-y-1 text-sm">
            <li>
              <Link
                to="/runs/$runId"
                params={{ runId }}
                className={link}
                onClick={open('test_matrix', { caseId: side.caseId })}
                data-testid="compare-open-case"
              >
                {side.failedAssertionIds.length > 0
                  ? t('compare.item.failedAssertions', { count: side.failedAssertionIds.length })
                  : t('compare.item.openCase')}
              </Link>
            </li>
            {side.evidenceIds.length === 0 ? (
              <li className="text-fg-muted" data-testid="compare-evidence-none">
                {t('compare.item.noEvidence')}
              </li>
            ) : (
              side.evidenceIds.map((evidenceId, index) => {
                // The server names the evidence (title and type) when the report lists it.
                const named = side.evidence?.find((item) => item.evidenceId === evidenceId);
                return (
                  <li key={evidenceId} className="min-w-0">
                    <Link
                      to="/runs/$runId"
                      params={{ runId }}
                      className={link}
                      onClick={open('evidence_viewer', { evidenceId })}
                      data-testid="compare-evidence"
                      data-evidence={evidenceId}
                      data-kind={named?.kind}
                    >
                      {named?.title ?? t('compare.item.evidence', { index: index + 1 })}
                    </Link>
                    {named !== undefined ? (
                      <span className="ml-1.5 text-xs text-fg-muted">
                        {t(`evidence.type.${named.kind}`)}
                      </span>
                    ) : null}
                  </li>
                );
              })
            )}
          </ul>
        </>
      )}
    </div>
  );
}

function Item({ item, comparison }: { item: ComparisonItem; comparison: RunComparison }) {
  const named = item.target ?? item.base;
  // What still fails in the newer run can be run again from here (acceptance: failure → rerun).
  const rerunnable =
    item.target !== null &&
    (item.classification === 'new_failure' || item.classification === 'unchanged_fail');
  return (
    <li
      className="flex min-w-0 flex-col gap-2 border-b border-line-subtle py-3 first:pt-0 last:border-b-0 last:pb-0"
      data-testid="compare-item"
      data-class={item.classification}
      data-key={item.key}
    >
      <div className="flex flex-wrap items-start gap-x-3 gap-y-1.5">
        <div className="flex min-w-0 flex-1 basis-56 flex-col gap-1">
          <h3 className="text-sm font-medium text-pretty break-words text-fg">
            {named?.title ?? item.key}
          </h3>
          {named ? (
            <p className="flex flex-wrap gap-x-2 text-xs text-fg-secondary">
              <span>{t(`run.cases.kind.${named.kind}`)}</span>
              <span>{t(`run.cases.technique.${named.technique}`)}</span>
            </p>
          ) : null}
        </div>
        {rerunnable && item.target ? (
          <RerunButton
            runId={comparison.target.runId}
            caseIds={[item.target.caseId]}
            from="report"
            ariaLabel={t('run.cases.rerunNamed', { title: item.target.title })}
          />
        ) : null}
      </div>
      {item.reason !== null ? (
        <p className="text-sm text-pretty text-fg-body" data-testid="compare-item-reason">
          <span className="text-fg-secondary">{t('compare.item.reason')}</span> {item.reason}
        </p>
      ) : null}
      <div className="grid min-w-0 gap-3 @md:grid-cols-2">
        <Side runId={comparison.base.runId} side={item.base} role="base" />
        <Side runId={comparison.target.runId} side={item.target} role="target" />
      </div>
    </li>
  );
}

/**
 * Two runs, test by test, in the server's classes: new failure, fixed, still failing, still
 * passing, not comparable (with the server's reason). Classes and counts are the server's.
 */
export function RunComparisonView({ comparison }: { comparison: RunComparison }) {
  const groups = groupItems(comparison.items);
  return (
    <>
      <div className="grid min-w-0 gap-3 @2xl:grid-cols-2" data-testid="compare-runs">
        <RunCard side={comparison.base} role="base" />
        <RunCard side={comparison.target} role="target" />
      </div>
      <p
        className="text-sm text-pretty text-fg-secondary"
        data-testid="compare-relation"
        data-relation={comparison.relation}
        data-matched-by={comparison.matchedBy}
      >
        {t(`compare.relation.${comparison.relation}`)}{' '}
        {t(`compare.matchedBy.${comparison.matchedBy}`)}
      </p>

      <RunSection title={t('compare.summary.title')} testId="compare-summary">
        <ul className="flex flex-wrap gap-x-4 gap-y-2">
          {CLASS_ORDER.map((classification) => (
            <li
              key={classification}
              className="flex items-center gap-2 text-sm text-fg-body"
              data-testid={`compare-count-${classification}`}
              data-count={comparison.counts[classification]}
            >
              <Badge tone={CLASS_TONE[classification]}>
                {t(`compare.class.${classification}.label`)}
              </Badge>
              <span className="font-mono tabular-nums">{comparison.counts[classification]}</span>
            </li>
          ))}
        </ul>
        <p className="text-xs text-pretty text-fg-secondary">{t('compare.summary.note')}</p>
      </RunSection>

      {comparison.items.length === 0 ? (
        <p className="text-sm text-fg-body" data-testid="compare-empty">
          {t('compare.empty')}
        </p>
      ) : null}

      {groups.map((group) =>
        group.items.length === 0 ? null : (
          <RunSection
            key={group.classification}
            title={t(`compare.class.${group.classification}.label`)}
            kicker={comparison.counts[group.classification]}
            testId={`compare-group-${group.classification}`}
          >
            <p className="text-xs text-pretty text-fg-secondary">
              {t(`compare.class.${group.classification}.hint`)}
            </p>
            <ul className="flex flex-col">
              {group.items.map((item) => (
                <Item key={item.key} item={item} comparison={comparison} />
              ))}
            </ul>
          </RunSection>
        ),
      )}
    </>
  );
}
