import type { Assertion, AssertionStatus, Evidence, TestCase } from '@studio/contracts';
import { FileImage } from 'lucide-react';
import { useMemo, useState, type ReactNode } from 'react';
import { useRunAssertions, useRunEvidence, useRunSteps, useTestRun } from '../../../api/runQueries';
import { Badge, Button, Select, StatusIndicator, type SelectOption } from '../../../ds';
import { t } from '../../../i18n';
import { cx } from '../../../lib/cx';
import { tagLabel, tagsOf } from '../../../runs/tags';
import {
  ASSERTION_STATUS,
  CASE_STATE,
  REPRODUCIBILITY,
  resultInfo,
  VERIFICATION_CLASS,
  type StatusInfo,
} from '../../../runs/status';
import type { WorkspacePanelProps } from '../../registry';
import { usePanelWorkspace } from '../../store';
import { FailureContext } from '../context/FailureContext';
import { showRunPanel } from '../evidence/shared';
import { Muted, PanelError, PanelLoading, PanelMessage, Section, TextList } from '../parts';
import { AssertionItem } from './AssertionItem';

const ALL = 'all';
type StatusFilter = AssertionStatus | typeof ALL;

/**
 * How the re-verification of a failed test ended, in the words of the result table
 * (`docs/EXECUTION.md`): replays that only partly showed the failure while the test stays
 * `failed` are "kısmen doğrulandı", not just "aralıklı".
 */
export function verificationInfo(testCase: Pick<TestCase, 'result' | 'verification'>): StatusInfo {
  const verification = testCase.verification;
  if (verification === null) return { tone: 'neutral', labelKey: 'matrix.verification.none' };
  if (verification.classification === 'flaky' && testCase.result === 'failed') {
    return { tone: 'warning', labelKey: 'matrix.verification.partial' };
  }
  return VERIFICATION_CLASS[verification.classification];
}

const card = 'flex min-w-0 flex-col gap-2 rounded-sm border border-line bg-panel px-3 py-2.5';

function Verification({ testCase }: { testCase: TestCase }) {
  const { verification } = testCase;
  const info = verificationInfo(testCase);
  if (verification === null) {
    return (
      <p className="text-sm text-fg-secondary" data-testid="verification-none">
        {t(info.labelKey)}
      </p>
    );
  }
  const confirmed = verification.classification === 'product_defect';
  return (
    <div className={card} data-testid="verification" data-class={verification.classification}>
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-xs text-fg-secondary">{t('matrix.verification.title')}</span>
        <Badge tone={info.tone}>{t(info.labelKey)}</Badge>
        <span className="text-xs text-fg-secondary">
          {t(REPRODUCIBILITY[verification.reproducibility])}
        </span>
      </div>
      <p className="text-sm text-fg-body">
        {t('matrix.verification.attempts', {
          failures: verification.failures,
          attempts: verification.attempts,
        })}
      </p>
      {verification.note ? (
        <p className="text-sm break-words whitespace-pre-wrap text-fg-body">{verification.note}</p>
      ) : null}
      {!confirmed && testCase.result === 'failed' ? (
        <p className="text-xs text-fg-secondary" data-testid="verification-unconfirmed">
          {t('matrix.verification.unconfirmed')}
        </p>
      ) : null}
    </div>
  );
}

function Defect({
  testCase,
  onOpenEvidence,
}: {
  testCase: TestCase;
  onOpenEvidence: (evidenceId: string) => void;
}) {
  const defect = testCase.defect;
  if (defect === null) return null;
  return (
    <div className={card} data-testid="defect">
      <span className="kicker">{t('matrix.defect.title')}</span>
      <p className="text-sm font-medium break-words text-fg">{defect.title}</p>
      <p className="text-sm break-words whitespace-pre-wrap text-fg-body">{defect.description}</p>
      {defect.preconditions.length > 0 ? (
        <div className="flex flex-col gap-1">
          <span className="text-xs text-fg-secondary">{t('matrix.defect.preconditions')}</span>
          <TextList items={defect.preconditions} />
        </div>
      ) : null}
      {defect.steps.length > 0 ? (
        <div className="flex flex-col gap-1">
          <span className="text-xs text-fg-secondary">{t('matrix.defect.steps')}</span>
          <ol className="flex list-decimal flex-col gap-1 pl-5 text-sm text-fg-body">
            {defect.steps.map((step, index) => (
              <li key={index} className="break-words">
                {step}
              </li>
            ))}
          </ol>
        </div>
      ) : null}
      <dl className="flex flex-col gap-1.5">
        {(
          [
            ['matrix.defect.expected', defect.expected],
            ['matrix.defect.actual', defect.actual],
            ['matrix.defect.environment', defect.environment],
            ['matrix.defect.reproducibility', t(REPRODUCIBILITY[defect.reproducibility])],
          ] as const
        ).map(([key, value]) => (
          <div key={key} className="flex flex-wrap items-baseline gap-x-2">
            <dt className="text-xs text-fg-secondary">{t(key)}:</dt>
            <dd className="min-w-0 text-sm break-words text-fg-body">{value}</dd>
          </div>
        ))}
      </dl>
      {defect.evidenceIds.length > 0 ? (
        <div className="flex flex-wrap gap-1.5">
          {defect.evidenceIds.map((evidenceId) => (
            <Button
              key={evidenceId}
              size="sm"
              icon={<FileImage className="size-3.5" aria-hidden="true" />}
              onClick={() => onOpenEvidence(evidenceId)}
            >
              {t('matrix.openEvidence')}
            </Button>
          ))}
        </div>
      ) : null}
    </div>
  );
}

function CaseSection({
  testCase,
  assertions,
  filtered,
  evidenceById,
  onOpenEvidence,
  onOpenStep,
  inspectedId,
  onInspect,
  renderFailure,
}: {
  testCase: TestCase;
  assertions: readonly Assertion[];
  /** A status filter is on: an empty list means "none match", not "none recorded". */
  filtered: boolean;
  evidenceById: ReadonlyMap<string, Evidence>;
  onOpenEvidence: (evidenceId: string, evidence?: Evidence) => void;
  onOpenStep: (stepId: string) => void;
  inspectedId: string | null;
  onInspect: (assertion: Assertion) => void;
  renderFailure: (assertion: Assertion) => ReactNode;
}) {
  const lifecycle = CASE_STATE[testCase.state];
  const result = resultInfo(testCase.result);
  return (
    <section
      data-case={testCase.id}
      data-result={testCase.result ?? 'none'}
      aria-label={t('matrix.caseLabel', { n: testCase.index + 1, title: testCase.title })}
      className="flex min-w-0 flex-col gap-2.5 border-t border-line-subtle pt-4 first:border-t-0 first:pt-0"
    >
      <header className="flex flex-col gap-1.5">
        <div className="flex flex-wrap items-start justify-between gap-x-3 gap-y-1.5">
          <h4 className="min-w-0 text-sm font-semibold break-words text-fg">
            <span className="font-mono text-xs font-normal text-fg-muted">
              {t('matrix.caseNumber', { n: testCase.index + 1 })}
            </span>{' '}
            {testCase.title}
          </h4>
          <div className="flex flex-wrap items-center gap-3">
            {testCase.state === 'finished' ? null : (
              <StatusIndicator
                tone={lifecycle.tone}
                label={t(lifecycle.labelKey)}
                pulse={testCase.state === 'running'}
              />
            )}
            <StatusIndicator
              tone={result.tone}
              label={t(result.labelKey)}
              data-testid="case-result"
            />
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          <Badge>{t(`matrix.kind.${testCase.kind}`)}</Badge>
          <Badge>{t(`matrix.technique.${testCase.technique}`)}</Badge>
          {(testCase.tags ?? []).map((tag) => (
            <span key={tag} data-testid="case-tag" data-tag={tag} className="inline-flex">
              <Badge>{tagLabel(tag)}</Badge>
            </span>
          ))}
          {testCase.hasSideEffects ? <Badge tone="warning">{t('matrix.sideEffects')}</Badge> : null}
        </div>
        <p className="text-sm break-words text-fg-body">
          <span className="text-fg-secondary">{t('matrix.caseExpected')}: </span>
          {testCase.expected}
        </p>
        {testCase.requirement ? (
          <p className="text-sm break-words text-fg-body">
            <span className="text-fg-secondary">{t('matrix.requirement')}: </span>
            {testCase.requirement}
          </p>
        ) : null}
        {testCase.resultReason ? (
          <p className="text-sm break-words text-fg-body" data-testid="case-reason">
            <span className="text-fg-secondary">{t('matrix.resultReason')}: </span>
            {testCase.resultReason}
          </p>
        ) : null}
      </header>

      {testCase.verification !== null || testCase.result === 'failed' ? (
        <Verification testCase={testCase} />
      ) : null}
      <Defect testCase={testCase} onOpenEvidence={onOpenEvidence} />

      {assertions.length > 0 ? (
        <ul
          className="flex min-w-0 flex-col gap-2"
          aria-label={t('matrix.assertionsOf', { title: testCase.title })}
        >
          {assertions.map((assertion) => (
            <AssertionItem
              key={assertion.id}
              assertion={assertion}
              evidenceById={evidenceById}
              onOpenEvidence={onOpenEvidence}
              onOpenStep={onOpenStep}
              onInspect={onInspect}
              inspected={assertion.id === inspectedId}
            >
              {assertion.id === inspectedId ? renderFailure(assertion) : null}
            </AssertionItem>
          ))}
        </ul>
      ) : filtered ? (
        <Muted>{t('matrix.noMatch')}</Muted>
      ) : testCase.state === 'finished' ? (
        <p className="text-sm text-fg-secondary" data-testid="case-no-assertions">
          {t('matrix.emptyCase')}
        </p>
      ) : (
        <Muted>{t('matrix.empty')}</Muted>
      )}
    </section>
  );
}

const NO_ASSERTIONS: Assertion[] = [];
const NO_EVIDENCE: Evidence[] = [];

function Matrix({
  runId,
  targetCaseId,
  targetStepId,
}: {
  runId: string;
  targetCaseId: string | null;
  targetStepId: string | null;
}) {
  const store = usePanelWorkspace();
  const [caseId, setCaseId] = useState<string>(targetCaseId ?? ALL);
  const [status, setStatus] = useState<StatusFilter>(ALL);
  // K-364: narrows the tests (table and sections) to those carrying the tag.
  const [tag, setTag] = useState<string>(ALL);
  // The panel was pointed at another test (a link from the timeline): follow it.
  const [seenTarget, setSeenTarget] = useState(targetCaseId);
  if (seenTarget !== targetCaseId) {
    setSeenTarget(targetCaseId);
    setCaseId(targetCaseId ?? ALL);
  }
  /*
   * The failure laid out side by side (expected | actual | the step's evidence). `undefined`:
   * the user has not chosen, so a panel pointed at a step opens on that step's first failed
   * assertion; `null`: the user closed it.
   */
  const [picked, setPicked] = useState<string | null | undefined>(undefined);
  const [seenStep, setSeenStep] = useState(targetStepId);
  if (seenStep !== targetStepId) {
    setSeenStep(targetStepId);
    setPicked(undefined);
  }

  const run = useTestRun(runId);
  const cases = run.data?.cases;
  // A case id that is not in the run filters nothing.
  const selectedCase =
    cases !== undefined && !cases.some((testCase) => testCase.id === caseId) ? ALL : caseId;
  const assertions = useRunAssertions(runId, {
    ...(selectedCase === ALL ? {} : { caseId: selectedCase }),
    ...(status === ALL ? {} : { status }),
  });
  const evidence = useRunEvidence(runId);

  const assertionList = assertions.data;
  const inspectedId =
    picked !== undefined
      ? picked
      : targetStepId === null
        ? null
        : (assertionList?.find(
            (assertion) =>
              assertion.stepId === targetStepId &&
              (assertion.status === 'failed' || assertion.status === 'error'),
          )?.id ?? null);
  // The step's own record names it in the failure view; read only while one is open.
  const steps = useRunSteps(inspectedId === null ? null : runId);
  const evidenceItems = evidence.data ?? NO_EVIDENCE;
  const evidenceById = useMemo(
    () => new Map(evidenceItems.map((item) => [item.id, item])),
    [evidenceItems],
  );
  const assertionItems = assertions.data ?? NO_ASSERTIONS;
  const byCase = useMemo(() => {
    const map = new Map<string, Assertion[]>();
    for (const assertion of assertionItems) {
      const list = map.get(assertion.caseId);
      if (list) list.push(assertion);
      else map.set(assertion.caseId, [assertion]);
    }
    return map;
  }, [assertionItems]);

  if (cases === undefined) {
    if (run.isError) return <PanelError error={run.error} onRetry={() => void run.refetch()} />;
    return <PanelLoading />;
  }
  if (cases.length === 0) return <PanelMessage title={t('matrix.noCases')} />;

  const statusOptions: SelectOption<StatusFilter>[] = [
    { value: ALL, label: t('matrix.filter.all') },
    ...(Object.keys(ASSERTION_STATUS) as AssertionStatus[]).map((value) => ({
      value,
      label: t(ASSERTION_STATUS[value].labelKey),
    })),
  ];
  const caseOptions: SelectOption<string>[] = [
    { value: ALL, label: t('matrix.filter.allCases') },
    ...cases.map((testCase) => ({
      value: testCase.id,
      label: `${testCase.index + 1}. ${testCase.title}`,
    })),
  ];
  const tags = tagsOf(cases);
  // A tag no test of the run carries filters nothing.
  const selectedTag = tags.includes(tag) ? tag : ALL;
  const tagOptions: SelectOption<string>[] = [
    { value: ALL, label: t('matrix.filter.allTags') },
    ...tags.map((value) => ({ value, label: tagLabel(value) })),
  ];
  const tagged = (testCase: TestCase): boolean =>
    selectedTag === ALL || (testCase.tags ?? []).includes(selectedTag);
  const listed = cases.filter(tagged);
  const filtered = status !== ALL;
  const shown = listed.filter((testCase) => {
    if (selectedCase !== ALL) return testCase.id === selectedCase;
    return !filtered || byCase.has(testCase.id);
  });

  const openEvidence = (evidenceId: string, item?: Evidence) => {
    const known = item ?? evidenceById.get(evidenceId);
    showRunPanel(
      store,
      known?.type === 'http_exchange' ? 'api_inspector' : 'evidence_viewer',
      runId,
      { evidenceId },
    );
  };
  const openStep = (stepId: string) => {
    showRunPanel(store, 'execution_timeline', runId, { stepId });
  };
  const renderFailure = (assertion: Assertion) => (
    <div className="border-t border-line-subtle pt-2.5">
      <FailureContext
        assertion={assertion}
        evidence={evidence.data}
        step={steps.data?.find((step) => step.id === assertion.stepId)}
        onOpenEvidence={(item) => openEvidence(item.id, item)}
        compact
      />
    </div>
  );

  return (
    <div className="@container flex min-w-0 flex-col gap-5 p-4" data-testid="test-matrix">
      <div className="overflow-x-auto rounded-md border border-line">
        <table className="w-full border-collapse text-left text-sm" aria-label={t('matrix.label')}>
          <thead>
            <tr className="border-b border-line bg-panel">
              {(['test', 'lifecycle', 'result', 'assertions'] as const).map((column) => (
                <th
                  key={column}
                  scope="col"
                  className={cx(
                    'kicker px-2.5 py-2 font-normal @md:px-3',
                    // A narrow panel has no room for a fourth column: the lifecycle moves
                    // under the test's title, still apart from the result.
                    column === 'lifecycle' && 'hidden @md:table-cell',
                  )}
                >
                  {t(`matrix.column.${column}`)}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {listed.map((testCase) => {
              const lifecycle = CASE_STATE[testCase.state];
              const result = resultInfo(testCase.result);
              const selected = selectedCase === testCase.id;
              return (
                <tr
                  key={testCase.id}
                  data-case-row={testCase.id}
                  data-state={testCase.state}
                  data-result={testCase.result ?? 'none'}
                  className={cx(
                    'border-b border-line-subtle align-top transition-colors motion-fast last:border-b-0 hover:bg-hover',
                    selected && 'bg-hover',
                  )}
                >
                  <th scope="row" className="w-full px-2.5 py-2 font-normal @md:px-3">
                    <button
                      type="button"
                      aria-pressed={selected}
                      onClick={() => setCaseId(selected ? ALL : testCase.id)}
                      className="min-w-0 rounded-xs text-left break-words text-fg underline-offset-2 hover:underline"
                    >
                      <span className="font-mono text-xs text-fg-muted">{testCase.index + 1}.</span>{' '}
                      {testCase.title}
                    </button>
                    <div className="mt-1 @md:hidden">
                      <StatusIndicator
                        tone={lifecycle.tone}
                        label={t(lifecycle.labelKey)}
                        pulse={testCase.state === 'running'}
                      />
                    </div>
                  </th>
                  <td className="hidden px-3 py-2 @md:table-cell">
                    <StatusIndicator
                      tone={lifecycle.tone}
                      label={t(lifecycle.labelKey)}
                      pulse={testCase.state === 'running'}
                    />
                  </td>
                  <td className="px-2.5 py-2 @md:px-3">
                    <StatusIndicator tone={result.tone} label={t(result.labelKey)} />
                  </td>
                  <td className="px-2.5 py-2 text-xs whitespace-nowrap text-fg-secondary @md:px-3">
                    {t('matrix.counts', {
                      passed: testCase.counts.passed,
                      total: testCase.counts.assertions,
                    })}
                    {testCase.counts.failed > 0 ? (
                      <span className="block text-failure">
                        {t('matrix.countsFailed', { failed: testCase.counts.failed })}
                      </span>
                    ) : null}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      {/* #100: the panel has no title heading of its own; this section is the first level. */}
      <Section title={t('matrix.assertions')} count={assertions.data?.length} level={3}>
        <div className="flex flex-wrap items-center gap-2">
          <Select
            value={selectedCase}
            onValueChange={setCaseId}
            options={caseOptions}
            aria-label={t('matrix.filter.caseLabel')}
            data-testid="matrix-case-filter"
            className="max-w-full min-w-0"
          />
          <Select<StatusFilter>
            value={status}
            onValueChange={setStatus}
            options={statusOptions}
            aria-label={t('matrix.filter.label')}
            data-testid="matrix-status-filter"
          />
          {tags.length > 0 ? (
            <Select
              value={selectedTag}
              onValueChange={setTag}
              options={tagOptions}
              aria-label={t('matrix.filter.tagLabel')}
              data-testid="matrix-tag-filter"
            />
          ) : null}
        </div>

        {assertions.data === undefined ? (
          assertions.isError ? (
            <PanelError error={assertions.error} onRetry={() => void assertions.refetch()} />
          ) : (
            <p className="text-sm text-fg-muted" role="status">
              {t('matrix.loading')}
            </p>
          )
        ) : shown.length === 0 ? (
          <Muted>{t('matrix.noMatch')}</Muted>
        ) : (
          <div className="flex min-w-0 flex-col gap-4 pt-1">
            {shown.map((testCase) => (
              <CaseSection
                key={testCase.id}
                testCase={testCase}
                assertions={byCase.get(testCase.id) ?? NO_ASSERTIONS}
                filtered={filtered}
                evidenceById={evidenceById}
                onOpenEvidence={openEvidence}
                onOpenStep={openStep}
                inspectedId={inspectedId}
                onInspect={(assertion) =>
                  setPicked(assertion.id === inspectedId ? null : assertion.id)
                }
                renderFailure={renderFailure}
              />
            ))}
          </div>
        )}
      </Section>
    </div>
  );
}

/**
 * `test_matrix` panel. Target: `runId`, optionally `caseId` (the test to open on) and `stepId`
 * (open that step's first failed assertion side by side with the step's evidence).
 *
 * The tests of a run against their lifecycle and their result (two separate columns), and
 * below them every recorded assertion with its expected and observed value, its source and
 * the way to its evidence and its step. Nothing is derived here: results, counts and the
 * verification of a failure are the server's.
 */
export default function TestMatrixPanel({ panel }: WorkspacePanelProps) {
  const runId = panel.target.runId ?? null;
  if (runId === null) return <PanelMessage title={t('matrix.noRun')} />;
  return (
    <Matrix
      key={runId}
      runId={runId}
      targetCaseId={panel.target.caseId ?? null}
      targetStepId={panel.target.stepId ?? null}
    />
  );
}
