import type { TestCase, TestRun } from '@studio/contracts';
import { Info, RotateCcw, Undo2 } from 'lucide-react';
import { useState } from 'react';
import { Notice } from '../agents/parts';
import { Badge, Button } from '../ds';
import { t } from '../i18n';
import { blockedCases } from './model';
import { CaseLabel, RunSection } from './parts';
import { canRetract, RunCaseRetract } from './RunCaseRetract';
import type { RerunState } from './RunRerun';
import type { OpenPanel } from './RunSummary';
import { tagLabel } from './tags';
import { runControls, VERIFICATION_CLASS } from './status';

/**
 * The tests of the run, in order, each with its own result and the server's reason for it.
 * In a rerun, tests that could not be replayed are named first as what they are: blocked with
 * a reason, not failed. The failure of a finished test can be withdrawn here ("Testi geri çek"),
 * while the run is live and after it ended.
 */
export function RunCases({
  run,
  cases,
  online,
  openPanel,
  rerun,
}: {
  run: TestRun;
  cases: readonly TestCase[];
  online: boolean;
  openPanel: OpenPanel;
  rerun: RerunState;
}) {
  const canRerun = runControls(run).rerun;
  const blocked = run.mode === 'replay' ? blockedCases(cases) : [];
  /** The test whose withdrawal is being asked about (one at a time). */
  const [retracting, setRetracting] = useState<string | null>(null);

  return (
    <RunSection
      title={t('run.cases.title')}
      kicker={cases.length > 0 ? t('runs.testCount', { count: cases.length }) : undefined}
      testId="run-cases"
    >
      {blocked.length > 0 ? (
        <Notice
          testId="run-replay-blocked"
          title={t('run.rerun.blockedTitle', { count: blocked.length })}
        >
          <p>{t('run.rerun.blockedBody')}</p>
        </Notice>
      ) : null}
      {cases.length === 0 ? (
        <p className="text-sm text-fg-muted" data-testid="run-cases-empty">
          {t('run.cases.empty')}
        </p>
      ) : (
        <ol className="flex flex-col" data-testid="run-case-list">
          {cases.map((testCase) => (
            <li
              key={testCase.id}
              data-testid={`run-case-${testCase.id}`}
              data-result={testCase.result ?? 'none'}
              data-state={testCase.state}
              className="flex flex-col gap-1.5 border-b border-line-subtle py-3 first:pt-0 last:border-b-0 last:pb-0"
            >
              <div className="flex flex-wrap items-start gap-x-3 gap-y-1.5">
                <div className="flex min-w-0 flex-1 basis-56 flex-col gap-1">
                  <h3 className="text-sm font-medium text-pretty text-fg">
                    <span className="mr-2 font-mono text-xs text-fg-muted">
                      {testCase.index + 1}
                    </span>
                    {testCase.title}
                  </h3>
                  <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-fg-secondary">
                    <CaseLabel testCase={testCase} />
                    <span>{t(`run.cases.kind.${testCase.kind}`)}</span>
                    <span>{t(`run.cases.technique.${testCase.technique}`)}</span>
                    {(testCase.tags ?? []).map((tag) => (
                      <span key={tag} data-testid="case-tag" data-tag={tag} className="inline-flex">
                        <Badge>{tagLabel(tag)}</Badge>
                      </span>
                    ))}
                    <span>{t('run.cases.stepCount', { count: testCase.counts.steps })}</span>
                    <span>
                      {t('run.cases.assertionCount', { count: testCase.counts.assertions })}
                    </span>
                    {testCase.hasSideEffects ? (
                      <Badge tone="warning">{t('run.cases.sideEffects')}</Badge>
                    ) : null}
                    {testCase.id === run.currentCaseId ? (
                      <Badge tone="running">{t('run.cases.current')}</Badge>
                    ) : null}
                  </div>
                </div>
                <div className="flex max-w-full shrink-0 flex-wrap items-center gap-1.5">
                  <Button
                    size="sm"
                    variant="ghost"
                    aria-label={t('run.cases.openNamed', { title: testCase.title })}
                    onClick={() => openPanel('test_matrix', { runId: run.id, caseId: testCase.id })}
                    data-testid="run-case-open"
                  >
                    {t('run.cases.open')}
                  </Button>
                  {canRerun ? (
                    <Button
                      size="sm"
                      icon={<RotateCcw className="size-3.5" aria-hidden="true" />}
                      aria-label={t('run.cases.rerunNamed', { title: testCase.title })}
                      disabled={!online || rerun.busy}
                      onClick={() =>
                        void rerun.start(
                          { caseIds: [testCase.id] },
                          t('run.rerun.caseStarted', { title: testCase.title }),
                        )
                      }
                      data-testid="run-case-rerun"
                    >
                      {t('run.controls.rerunCase')}
                    </Button>
                  ) : null}
                  {canRetract(testCase) ? (
                    <Button
                      size="sm"
                      variant="ghost"
                      icon={<Undo2 className="size-3.5" aria-hidden="true" />}
                      aria-label={t('run.cases.retractNamed', { title: testCase.title })}
                      aria-expanded={retracting === testCase.id}
                      onClick={() => setRetracting(retracting === testCase.id ? null : testCase.id)}
                      data-testid="run-case-retract"
                    >
                      {t('run.cases.retract')}
                    </Button>
                  ) : null}
                </div>
              </div>
              {testCase.resultReason && testCase.result === 'passed' ? (
                // K-136: a pass that made up for a technical step failure says so, quietly.
                <p
                  className="flex items-start gap-1.5 text-xs text-pretty text-fg-secondary"
                  data-testid="run-case-pass-note"
                >
                  <Info className="mt-0.5 size-3.5 shrink-0 text-warning" aria-hidden="true" />
                  <span>
                    <span className="font-medium">{t('run.cases.passNote')}: </span>
                    {testCase.resultReason}
                  </span>
                </p>
              ) : testCase.resultReason ? (
                <p className="text-sm text-pretty text-fg-body" data-testid="run-case-reason">
                  <span className="text-fg-secondary">{t('run.cases.resultReason')}: </span>
                  {testCase.resultReason}
                </p>
              ) : null}
              {testCase.verification ? (
                <p
                  className="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm text-pretty text-fg-body"
                  data-testid="run-case-verification"
                  data-class={testCase.verification.classification}
                >
                  <Badge tone={VERIFICATION_CLASS[testCase.verification.classification].tone}>
                    {t(VERIFICATION_CLASS[testCase.verification.classification].labelKey)}
                  </Badge>
                  {testCase.verification.note}
                </p>
              ) : null}
              {retracting === testCase.id && canRetract(testCase) ? (
                <RunCaseRetract
                  run={run}
                  testCase={testCase}
                  online={online}
                  onClose={() => setRetracting(null)}
                />
              ) : null}
            </li>
          ))}
        </ol>
      )}
    </RunSection>
  );
}
