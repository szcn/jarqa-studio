import type {
  RerunCasePrediction,
  RerunDefinitionStatus,
  RerunMissingVersionMode,
  RerunPlan,
  TestCase,
} from '@studio/contracts';
import { useNavigate } from '@tanstack/react-router';
import { RotateCcw } from 'lucide-react';
import { useId, useMemo, useRef, useState } from 'react';
import { Notice } from '../../agents/parts';
import { queryClient } from '../../api/queries';
import { readFailureText } from '../../api/readFailure';
import {
  createRerunKeys,
  findLiveRerun,
  isRerunConflict,
  rerunApi,
  useRerunPlan,
  type RerunSelection,
} from '../../api/rerun';
import { runKeys, useTestRun } from '../../api/runQueries';
import { isOnline } from '../../connection/machine';
import { useConnection } from '../../connection/monitor';
import { Badge, Button, Dialog, Skeleton, type Tone } from '../../ds';
import { t } from '../../i18n';
import { describeControlFailure, failedCases, type ControlFailure } from '../model';
import { CaseLabel } from '../parts';

export type RerunOrigin = 'report' | 'run';

export interface RerunDialogProps {
  /** The source run. The new run gets its own id and points back to this one. */
  runId: string;
  /** Rerun exactly these tests (a failure of the report, one row of the run screen). */
  caseIds?: readonly string[];
  from?: RerunOrigin;
  open: boolean;
  onOpenChange(open: boolean): void;
}

type Mode = 'all' | 'failed' | 'chosen';

const DEFINITION_TONE: Record<RerunDefinitionStatus['status'], Tone> = {
  recorded_available: 'neutral',
  recorded_missing: 'warning',
  not_recorded: 'neutral',
};

const check = 'mt-0.5 size-4 shrink-0 accent-brand-fill disabled:cursor-not-allowed';
const heading = 'kicker';

function CaseRow({ testCase }: { testCase: TestCase }) {
  return (
    <span className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-1">
      <span className="min-w-0 text-sm break-words text-fg">
        <span className="mr-1.5 font-mono text-xs text-fg-muted">{testCase.index + 1}</span>
        {testCase.title}
      </span>
      <CaseLabel testCase={testCase} />
      {testCase.hasSideEffects ? <Badge tone="warning">{t('run.cases.sideEffects')}</Badge> : null}
    </span>
  );
}

const PREDICTION_TONE: Record<RerunCasePrediction['outcome'], Tone> = {
  will_run: 'neutral',
  will_be_blocked: 'warning',
  excluded: 'neutral',
};

/**
 * What the server predicts for one selected test, computed with the engine's own rules before
 * anything starts: it will run, it will be recorded as blocked (with the reason the engine
 * will write), or it is left out of the rerun. Nothing is guessed here.
 */
function Prediction({ prediction }: { prediction: RerunCasePrediction }) {
  return (
    <div
      className="flex min-w-0 flex-col gap-0.5"
      data-testid="rerun-prediction"
      data-outcome={prediction.outcome}
      data-code={prediction.code ?? ''}
    >
      <span className="self-start">
        <Badge tone={PREDICTION_TONE[prediction.outcome]}>
          {t(`rerun.prediction.${prediction.outcome}`)}
        </Badge>
      </span>
      {prediction.reason !== null ? (
        <p
          className="text-xs text-pretty break-words text-fg-body"
          data-testid="rerun-prediction-reason"
        >
          {prediction.reason}
        </p>
      ) : null}
      {prediction.setupCode !== null && prediction.setupCode !== undefined ? (
        <p
          className="text-xs break-words text-fg-secondary"
          data-testid="rerun-prediction-setup-code"
          data-code={prediction.setupCode}
        >
          {t('rerun.prediction.setupCode', {
            code: t(`rerun.blockCode.${prediction.setupCode}`),
          })}
        </p>
      ) : null}
      {prediction.secretNames.length > 0 ? (
        <p className="text-xs break-words text-fg-secondary" data-testid="rerun-prediction-secrets">
          {t('rerun.prediction.secretNames', { names: prediction.secretNames.join(', ') })}
        </p>
      ) : null}
    </div>
  );
}

function Definitions({ plan }: { plan: RerunPlan }) {
  if (plan.definitions.length === 0)
    return (
      <p className="text-sm text-fg-muted" data-testid="rerun-definitions-none">
        {t('rerun.definitions.none')}
      </p>
    );
  return (
    <ul className="flex flex-col gap-2" data-testid="rerun-definitions">
      {plan.definitions.map((definition) => (
        <li
          key={`${definition.kind}:${definition.name}`}
          className="flex min-w-0 flex-col gap-1 rounded-sm border border-line-subtle px-2.5 py-2"
          data-testid="rerun-definition"
          data-kind={definition.kind}
          data-name={definition.name}
          data-status={definition.status}
          data-drift={definition.drift}
        >
          <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
            <span className="text-xs text-fg-secondary">
              {t(`rerun.definitions.kind.${definition.kind}`)}
            </span>
            <span className="min-w-0 font-mono text-xs break-all text-fg">{definition.name}</span>
            <span className="text-xs text-fg-secondary">
              {definition.recordedVersion !== null
                ? t('rerun.definitions.version', { version: definition.recordedVersion })
                : t('rerun.definitions.versionUnknown')}
              {definition.recordedRevision !== null
                ? ` · ${t('rerun.definitions.revision', { revision: definition.recordedRevision })}`
                : ''}
            </span>
            <Badge tone={DEFINITION_TONE[definition.status]}>
              {t(`rerun.definitions.status.${definition.status}`)}
            </Badge>
          </div>
          <p className="text-xs text-pretty text-fg-body">{definition.message}</p>
        </li>
      ))}
    </ul>
  );
}

function Plan({ plan }: { plan: RerunPlan }) {
  const effects = plan.sideEffects;
  const writes = (allowed: boolean) =>
    t(allowed ? 'environments.writes.allowed' : 'environments.writes.readOnly');
  return (
    <div
      className="flex flex-col gap-3"
      data-testid="rerun-plan"
      data-selected={plan.cases.selected}
      data-will-be-blocked={plan.cases.willBeBlocked}
      data-excluded={plan.cases.excluded ?? 0}
      data-missing-definitions={plan.hasMissingDefinitions ? 'true' : 'false'}
      data-side-effects={effects.effective ? 'effective' : 'off'}
    >
      {plan.blocker !== null ? (
        <Notice tone="failure" title={t('rerun.plan.blocker')} testId="rerun-blocker">
          <p>{plan.blocker}</p>
        </Notice>
      ) : null}
      <p className="text-xs text-pretty text-fg-secondary" data-testid="rerun-plan-note">
        {plan.note}
      </p>
      <p className="text-sm text-fg-body" data-testid="rerun-plan-counts">
        {t('rerun.plan.counts', {
          selected: plan.cases.selected,
          withSideEffects: plan.cases.withSideEffects,
          willBeBlocked: plan.cases.willBeBlocked,
        })}
      </p>
      {(plan.cases.excluded ?? 0) > 0 ? (
        <p className="text-sm text-fg-body" data-testid="rerun-plan-excluded">
          {t('rerun.plan.excluded', { count: plan.cases.excluded ?? 0 })}
        </p>
      ) : null}

      <section className="flex flex-col gap-1.5" aria-label={t('rerun.sideEffects.title')}>
        <h3 className={heading}>{t('rerun.sideEffects.title')}</h3>
        <div data-testid="rerun-side-effects-verdict">
          <Notice tone={effects.requested && !effects.effective ? 'warning' : 'info'}>
            <p>{effects.note}</p>
            <p className="text-xs text-fg-secondary">
              {t('rerun.sideEffects.now', {
                kind:
                  effects.environmentKind === null
                    ? t('rerun.sideEffects.environmentGone')
                    : t(`environments.kind.${effects.environmentKind}`),
                writes: writes(effects.environmentAllowsWrites),
              })}{' '}
              {t('rerun.sideEffects.recorded', { writes: writes(effects.recordedAllowsWrites) })}
            </p>
          </Notice>
        </div>
      </section>

      <section className="flex flex-col gap-1.5" aria-label={t('rerun.definitions.title')}>
        <h3 className={heading}>{t('rerun.definitions.title')}</h3>
        {plan.hasMissingDefinitions ? (
          <Notice
            tone="warning"
            title={t('rerun.definitions.missingTitle')}
            testId="rerun-missing-definitions"
          >
            <p>{t('rerun.definitions.missingBody')}</p>
          </Notice>
        ) : null}
        <Definitions plan={plan} />
      </section>
    </div>
  );
}

function RerunBody({
  runId,
  caseIds,
  from,
  onClose,
}: Pick<RerunDialogProps, 'runId' | 'caseIds' | 'from'> & { onClose(): void }) {
  const online = useConnection(isOnline);
  const navigate = useNavigate();
  const detail = useTestRun(runId);
  const cases = useMemo(() => detail.data?.cases ?? [], [detail.data]);
  const failed = useMemo(() => failedCases(cases), [cases]);
  const named = caseIds !== undefined && caseIds.length > 0;

  const [mode, setMode] = useState<Mode>(named ? 'chosen' : 'all');
  /** Failed tests the user took OUT of the rerun; everything else that failed is in. */
  const [dropped, setDropped] = useState<readonly string[]>([]);
  const [allowSideEffects, setAllowSideEffects] = useState(false);
  const [acknowledged, setAcknowledged] = useState(false);
  /** The user's choice for tests whose recorded version is gone; null: the server's default. */
  const [missingMode, setMissingMode] = useState<RerunMissingVersionMode | null>(null);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<ControlFailure | null>(null);
  /** #160: a rerun of this run is already live; the dialog offers it instead of an error. */
  const [live, setLive] = useState<string | null>(null);
  const keys = useRef(createRerunKeys());
  const scopeName = useId();
  const effectsId = useId();
  const ackId = useId();
  const missingName = useId();

  const picked = useMemo(
    () => failed.filter((testCase) => !dropped.includes(testCase.id)).map((c) => c.id),
    [failed, dropped],
  );
  const selection: RerunSelection = useMemo(() => {
    const missing = missingMode === null ? {} : { onMissingVersion: missingMode };
    return mode === 'chosen'
      ? { scope: 'all', caseIds: caseIds ?? [], allowSideEffects, ...missing }
      : mode === 'failed'
        ? { scope: 'failed', caseIds: picked, allowSideEffects, ...missing }
        : { scope: 'all', allowSideEffects, ...missing };
  }, [mode, caseIds, picked, allowSideEffects, missingMode]);
  const nothingPicked = mode === 'failed' && picked.length === 0;
  const plan = useRerunPlan(runId, selection, detail.data !== undefined && !nothingPicked);
  const current = nothingPicked ? undefined : plan.data;
  const predictions = useMemo(
    () => new Map((current?.predictions ?? []).map((item) => [item.caseId, item])),
    [current],
  );
  // The server offers what can be done about a missing version; then the choice replaces the
  // acknowledgement (an older server sends no options and the acknowledgement stays).
  const missingVersion = current?.hasMissingDefinitions ? current.missingVersion : undefined;

  const shown =
    mode === 'all'
      ? cases
      : mode === 'failed'
        ? failed
        : (caseIds ?? []).flatMap((id) => cases.find((testCase) => testCase.id === id) ?? []);
  const unknown =
    mode === 'chosen'
      ? (caseIds ?? []).filter((id) => !cases.some((testCase) => testCase.id === id))
      : [];

  const canStart =
    online &&
    current !== undefined &&
    !plan.isFetching &&
    current.blocker === null &&
    (!current.hasMissingDefinitions || missingVersion !== undefined || acknowledged);

  async function start() {
    if (busy || !canStart) return;
    setBusy(true);
    setFailure(null);
    setLive(null);
    try {
      // #160 (K-133): the same request after a lost answer is the same run, not a second one.
      const answer = await rerunApi.start(runId, selection, keys.current.keyFor(runId, selection));
      keys.current.settle();
      void queryClient.invalidateQueries({ queryKey: runKeys.lists });
      onClose();
      // The new run's screen names its source run (`rerunOf`) and links back to it.
      await navigate({ to: '/runs/$runId', params: { runId: answer.run.id } });
    } catch (error) {
      keys.current.settle(error);
      const running = isRerunConflict(error) ? await findLiveRerun(runId) : null;
      if (running !== null) setLive(running);
      else setFailure(describeControlFailure(error));
      setBusy(false);
    }
  }

  async function openLive(id: string) {
    onClose();
    await navigate({ to: '/runs/$runId', params: { runId: id } });
  }

  return (
    <div
      className="flex flex-col gap-4"
      data-testid="rerun-dialog"
      data-run-id={runId}
      data-from={from ?? 'run'}
      data-mode={mode}
    >
      <div className="-mr-2 flex max-h-96 flex-col gap-4 overflow-y-auto pr-2">
        {!online ? (
          <Notice tone="warning" testId="rerun-offline">
            {t('rerun.offline')}
          </Notice>
        ) : null}

        {detail.data === undefined ? (
          detail.isError ? (
            <Notice
              tone="failure"
              title={t('rerun.runError')}
              testId="rerun-run-error"
              actions={
                <Button size="sm" onClick={() => void detail.refetch()}>
                  {t('common.retry')}
                </Button>
              }
            >
              {readFailureText(detail.error).summary}
            </Notice>
          ) : (
            <div role="status" aria-label={t('rerun.plan.loading')} data-testid="rerun-loading">
              <Skeleton className="h-3 w-56" />
            </div>
          )
        ) : (
          <>
            {named ? null : (
              <fieldset className="flex flex-col gap-2">
                <legend className={`${heading} mb-1.5`}>{t('rerun.scope.label')}</legend>
                <label className="flex items-start gap-2.5 text-sm text-fg">
                  <input
                    type="radio"
                    name={scopeName}
                    checked={mode === 'all'}
                    onChange={() => setMode('all')}
                    className={check}
                    data-testid="rerun-scope-all"
                  />
                  {t('rerun.scope.all', { count: cases.length })}
                </label>
                <label
                  className={
                    failed.length === 0
                      ? 'flex items-start gap-2.5 text-sm text-fg-muted'
                      : 'flex items-start gap-2.5 text-sm text-fg'
                  }
                >
                  <input
                    type="radio"
                    name={scopeName}
                    checked={mode === 'failed'}
                    disabled={failed.length === 0}
                    onChange={() => setMode('failed')}
                    className={check}
                    data-testid="rerun-scope-failed"
                  />
                  {failed.length === 0
                    ? t('run.rerun.failedNone')
                    : t('rerun.scope.failed', { count: failed.length })}
                </label>
              </fieldset>
            )}

            <section className="flex flex-col gap-1.5" aria-label={t('rerun.tests.title')}>
              <h3 className={heading}>
                {t(mode === 'failed' ? 'rerun.tests.pick' : 'rerun.tests.title')}
              </h3>
              {shown.length === 0 && unknown.length === 0 ? (
                <p className="text-sm text-fg-muted" data-testid="rerun-tests-none">
                  {t('run.rerun.noCases')}
                </p>
              ) : (
                <ul className="flex flex-col gap-1.5" data-testid="rerun-tests">
                  {shown.map((testCase) => (
                    <li
                      key={testCase.id}
                      data-testid="rerun-test"
                      data-case-id={testCase.id}
                      className="min-w-0"
                    >
                      {mode === 'failed' ? (
                        <label className="flex min-w-0 items-start gap-2.5">
                          <input
                            type="checkbox"
                            checked={!dropped.includes(testCase.id)}
                            onChange={(event) =>
                              setDropped(
                                event.target.checked
                                  ? dropped.filter((id) => id !== testCase.id)
                                  : [...dropped, testCase.id],
                              )
                            }
                            className={check}
                            data-testid="rerun-test-pick"
                          />
                          <CaseRow testCase={testCase} />
                        </label>
                      ) : (
                        <div className="flex min-w-0">
                          <CaseRow testCase={testCase} />
                        </div>
                      )}
                      {predictions.has(testCase.id) ? (
                        <div className={mode === 'failed' ? 'mt-1 pl-6.5' : 'mt-1'}>
                          <Prediction prediction={predictions.get(testCase.id)!} />
                        </div>
                      ) : null}
                    </li>
                  ))}
                  {unknown.map((id) => (
                    <li key={id} className="text-sm text-fg-muted" data-testid="rerun-test-unknown">
                      {t('rerun.tests.unknown', { id })}
                    </li>
                  ))}
                </ul>
              )}
              {nothingPicked ? (
                <p role="alert" className="text-sm text-fg-body" data-testid="rerun-none-picked">
                  {t('rerun.tests.nonePicked')}
                </p>
              ) : null}
            </section>

            <div className="flex items-start gap-2.5">
              <input
                id={effectsId}
                type="checkbox"
                checked={allowSideEffects}
                aria-describedby={`${effectsId}-hint`}
                onChange={(event) => setAllowSideEffects(event.target.checked)}
                className={check}
                data-testid="rerun-allow-side-effects"
              />
              <div className="flex min-w-0 flex-col gap-0.5">
                <label htmlFor={effectsId} className="text-sm text-fg">
                  {t('rerun.sideEffects.allow')}
                </label>
                <p id={`${effectsId}-hint`} className="text-xs text-pretty text-fg-secondary">
                  {t('rerun.sideEffects.hint')}
                </p>
              </div>
            </div>

            {nothingPicked ? null : current !== undefined ? (
              <div aria-busy={plan.isFetching}>
                <Plan plan={current} />
              </div>
            ) : plan.isError ? (
              <div data-testid="rerun-plan-error">
                <Notice
                  tone="failure"
                  title={t('rerun.plan.error')}
                  actions={
                    <Button size="sm" onClick={() => void plan.refetch()}>
                      {t('common.retry')}
                    </Button>
                  }
                >
                  {describeControlFailure(plan.error).detail ? (
                    <pre className="max-h-24 overflow-auto font-mono text-xs whitespace-pre-wrap">
                      {describeControlFailure(plan.error).detail}
                    </pre>
                  ) : null}
                </Notice>
              </div>
            ) : online ? (
              <div
                role="status"
                aria-label={t('rerun.plan.loading')}
                className="flex flex-col gap-2"
                data-testid="rerun-plan-loading"
              >
                <Skeleton className="h-3 w-64 max-w-full" />
                <Skeleton className="h-3 w-48 max-w-full" />
              </div>
            ) : null}

            {/* Without per-test predictions (an older server) the general rule is said instead. */}
            {current !== undefined && current.predictions === undefined ? (
              <Notice testId="rerun-credentials">{t('rerun.credentials')}</Notice>
            ) : null}

            {missingVersion !== undefined ? (
              <fieldset className="flex flex-col gap-2" data-testid="rerun-missing-version">
                <legend className={`${heading} mb-1.5`}>{t('rerun.missingVersion.label')}</legend>
                {missingVersion.options.map((option) => (
                  <label key={option.value} className="flex items-start gap-2.5 text-sm text-fg">
                    <input
                      type="radio"
                      name={missingName}
                      checked={(missingMode ?? missingVersion.applied) === option.value}
                      onChange={() => setMissingMode(option.value)}
                      className={check}
                      data-testid="rerun-missing-option"
                      data-value={option.value}
                    />
                    <span className="flex min-w-0 flex-col gap-0.5">
                      <span>{option.label}</span>
                      <span className="text-xs text-pretty text-fg-secondary">{option.note}</span>
                      {option.excludesCaseIds.length > 0 ? (
                        <span className="text-xs text-fg-secondary">
                          {t('rerun.missingVersion.excludes', {
                            count: option.excludesCaseIds.length,
                          })}
                        </span>
                      ) : null}
                    </span>
                  </label>
                ))}
              </fieldset>
            ) : current?.hasMissingDefinitions ? (
              <div className="flex items-start gap-2.5">
                <input
                  id={ackId}
                  type="checkbox"
                  checked={acknowledged}
                  onChange={(event) => setAcknowledged(event.target.checked)}
                  className={check}
                  data-testid="rerun-missing-ack"
                />
                <label htmlFor={ackId} className="text-sm text-fg">
                  {t('rerun.definitions.acknowledge')}
                </label>
              </div>
            ) : null}
          </>
        )}
      </div>

      {live !== null ? (
        <div data-testid="rerun-live" data-run-id={live}>
          <Notice
            title={t('run.rerun.alreadyLive')}
            actions={
              <Button size="sm" onClick={() => void openLive(live)} data-testid="rerun-live-open">
                {t('run.rerun.openLive')}
              </Button>
            }
          >
            <span className="font-mono text-xs text-fg-secondary">{live}</span>
          </Notice>
        </div>
      ) : null}
      {failure ? (
        <div data-testid="rerun-error" data-refused={failure.refused ? 'true' : 'false'}>
          <Notice tone={failure.refused ? 'warning' : 'failure'} title={failure.message}>
            {failure.detail ? (
              <pre className="max-h-24 overflow-auto font-mono text-xs whitespace-pre-wrap">
                {failure.detail}
              </pre>
            ) : null}
          </Notice>
        </div>
      ) : null}
      <div className="flex flex-wrap justify-end gap-2">
        <Button onClick={onClose} data-testid="rerun-cancel">
          {t('common.cancel')}
        </Button>
        <Button
          variant="primary"
          icon={<RotateCcw className="size-3.5" aria-hidden="true" />}
          loading={busy}
          disabled={!canStart}
          onClick={() => void start()}
          data-testid="rerun-start"
        >
          {t('rerun.start')}
        </Button>
      </div>
    </div>
  );
}

/**
 * Rerun, decided with the server's plan in view: which tests, which recorded agent and skill
 * versions (and plainly when a recorded version no longer exists), how the side-effect
 * permission is judged against the environment as it is now, and what would stop the rerun.
 * Starting it creates a NEW run that points back to this one; this run's records stay as they
 * are. The dialog then moves to the new run.
 */
export function RerunDialog({ runId, caseIds, from, open, onOpenChange }: RerunDialogProps) {
  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      title={t('rerun.dialog.title')}
      description={t('rerun.dialog.description')}
      closeLabel={t('common.close')}
    >
      {open ? (
        <RerunBody
          runId={runId}
          caseIds={caseIds}
          from={from}
          onClose={() => onOpenChange(false)}
        />
      ) : null}
    </Dialog>
  );
}
