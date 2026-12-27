import type { TestCase, TestRun } from '@studio/contracts';
import { Link } from '@tanstack/react-router';
import { RotateCcw } from 'lucide-react';
import { useId, useRef, useState } from 'react';
import { Notice } from '../agents/parts';
import { queryClient } from '../api/queries';
import { createRerunKeys, findLiveRerun, isRerunConflict } from '../api/rerun';
import { runKeys } from '../api/runQueries';
import { testRunsApi, type RerunInput } from '../api/testRuns';
import { Button, buttonClass } from '../ds';
import { t } from '../i18n';
import { CompareLink } from '../reports/compare/CompareLink';
import { describeControlFailure, failedCases, type ControlFailure } from './model';
import { RunSection } from './parts';
import { RerunButton } from './rerun';
import { runControls } from './status';

export interface RerunState {
  busy: boolean;
  /** The run the last rerun created, with the sentence that announces it. */
  started: { run: TestRun; message: string } | null;
  /**
   * #160: the rerun was refused because one of this run is already live; this is that run.
   * Shown instead of an error: nothing failed, the rerun the user wants is already going.
   */
  live: { runId: string } | null;
  failure: ControlFailure | null;
  start(body: RerunInput, message?: string): Promise<void>;
}

/** One rerun at a time for the whole screen: the form and the per-test buttons share it. */
export function useRerun(runId: string): RerunState {
  const [busy, setBusy] = useState(false);
  const [started, setStarted] = useState<RerunState['started']>(null);
  const [live, setLive] = useState<RerunState['live']>(null);
  const [failure, setFailure] = useState<ControlFailure | null>(null);
  // #160 (K-133): a request repeated after a lost answer carries the same key.
  const keys = useRef(createRerunKeys());

  async function start(body: RerunInput, message = t('run.rerun.started')) {
    if (busy) return;
    setBusy(true);
    setFailure(null);
    setStarted(null);
    setLive(null);
    try {
      const answer = await testRunsApi.rerun(runId, {
        ...body,
        clientRequestId: keys.current.keyFor(runId, body),
      });
      keys.current.settle();
      setStarted({ run: answer.run, message });
      void queryClient.invalidateQueries({ queryKey: runKeys.lists });
    } catch (error) {
      keys.current.settle(error);
      const running = isRerunConflict(error) ? await findLiveRerun(runId) : null;
      if (running !== null) setLive({ runId: running });
      else setFailure(describeControlFailure(error));
    } finally {
      setBusy(false);
    }
  }
  return { busy, started, live, failure, start };
}

type Scope = 'all' | 'failed';

/**
 * Rerun: a NEW run that replays the recorded steps without a model. Only for a run that has
 * ended. What a replay cannot do is said before it starts: a test that used a credential is
 * recorded "blocked" with its reason, which is not a failure; one step cannot be retried in
 * place.
 *
 * FAZ 6: "Planı gör ve başlat" opens the rerun dialog, which shows the server's plan (recorded
 * agent and skill versions, the side-effect permission as judged against the environment now,
 * what blocks the rerun) before anything starts. A rerun links to the comparison with its
 * source run, and a started rerun to the comparison with this one.
 */
export function RunRerun({
  run,
  cases,
  online,
  rerun,
}: {
  run: TestRun;
  cases: readonly TestCase[];
  online: boolean;
  rerun: RerunState;
}) {
  const can = runControls(run).rerun;
  const failed = failedCases(cases);
  const [scope, setScope] = useState<Scope>('all');
  const [allowSideEffects, setAllowSideEffects] = useState(false);
  const name = useId();
  const sideEffectsId = useId();
  const effectiveScope: Scope = scope === 'failed' && failed.length === 0 ? 'all' : scope;

  return (
    <RunSection title={t('run.rerun.title')} testId="run-rerun">
      <p className="text-sm text-pretty text-fg-secondary">{t('run.rerun.body')}</p>
      {!can ? (
        <>
          <p className="text-sm text-fg-body" data-testid="run-rerun-not-ended">
            {t('run.rerun.notEnded')}
          </p>
          <p className="text-xs text-pretty text-fg-secondary" data-testid="run-retry-step">
            {t('run.controls.retryStepUnavailable')}
          </p>
        </>
      ) : cases.length === 0 ? (
        <p className="text-sm text-fg-body" data-testid="run-rerun-no-cases">
          {t('run.rerun.noCases')}
        </p>
      ) : (
        <>
          <fieldset className="flex flex-col gap-2">
            <legend className="kicker mb-1.5">{t('run.rerun.scopeLabel')}</legend>
            <label className="flex items-center gap-2.5 text-sm text-fg">
              <input
                type="radio"
                name={name}
                checked={effectiveScope === 'all'}
                onChange={() => setScope('all')}
                className="size-4 shrink-0 accent-brand-fill"
                data-testid="run-rerun-scope-all"
              />
              {t('run.rerun.scopeAll')}
            </label>
            <label
              className={
                failed.length === 0
                  ? 'flex items-center gap-2.5 text-sm text-fg-muted'
                  : 'flex items-center gap-2.5 text-sm text-fg'
              }
            >
              <input
                type="radio"
                name={name}
                checked={effectiveScope === 'failed'}
                disabled={failed.length === 0}
                onChange={() => setScope('failed')}
                className="size-4 shrink-0 accent-brand-fill disabled:cursor-not-allowed"
                data-testid="run-rerun-scope-failed"
              />
              {failed.length === 0
                ? t('run.rerun.failedNone')
                : t('run.rerun.scopeFailedCount', { count: failed.length })}
            </label>
          </fieldset>
          <div className="flex items-start gap-2.5">
            <input
              id={sideEffectsId}
              type="checkbox"
              checked={allowSideEffects}
              aria-describedby={`${sideEffectsId}-hint`}
              onChange={(event) => setAllowSideEffects(event.target.checked)}
              className="mt-0.5 size-4 shrink-0 accent-brand-fill"
              data-testid="run-rerun-side-effects"
            />
            <div className="flex min-w-0 flex-col gap-0.5">
              <label htmlFor={sideEffectsId} className="text-sm text-fg">
                {t('run.rerun.allowSideEffects')}
              </label>
              <p id={`${sideEffectsId}-hint`} className="text-xs text-pretty text-fg-secondary">
                {t('run.rerun.sideEffectsHint')}
              </p>
            </div>
          </div>
          <Notice testId="run-rerun-blocked-hint">{t('run.rerun.blockedHint')}</Notice>
          <div className="flex flex-wrap items-center gap-2">
            <Button
              variant="primary"
              icon={<RotateCcw className="size-3.5" aria-hidden="true" />}
              loading={rerun.busy}
              disabled={!online}
              onClick={() =>
                void rerun.start(
                  effectiveScope === 'failed'
                    ? // Named, so the new run holds exactly the tests counted above.
                      { scope: 'failed', caseIds: failed.map((c) => c.id), allowSideEffects }
                    : { scope: 'all', allowSideEffects },
                )
              }
              data-testid="run-rerun-start"
            >
              {t('run.rerun.start')}
            </Button>
            {/* The server's plan first: recorded versions, permission as judged now, blockers. */}
            <RerunButton runId={run.id} from="run" size="md" label={t('rerun.planButton')} />
          </div>
        </>
      )}

      {rerun.started ? (
        <Notice
          testId="run-rerun-started"
          title={rerun.started.message}
          actions={
            <Link
              to="/runs/$runId"
              params={{ runId: rerun.started.run.id }}
              className={buttonClass('secondary', 'sm')}
              data-testid="run-rerun-open"
            >
              {t('run.rerun.openNew')}
            </Link>
          }
        >
          <span className="font-mono text-xs text-fg-secondary">{rerun.started.run.id}</span>
          <CompareLink runId={run.id} otherId={rerun.started.run.id}>
            {t('compare.linkRerun')}
          </CompareLink>
        </Notice>
      ) : null}
      {rerun.live ? (
        <Notice
          testId="run-rerun-live"
          title={t('run.rerun.alreadyLive')}
          actions={
            <Link
              to="/runs/$runId"
              params={{ runId: rerun.live.runId }}
              className={buttonClass('secondary', 'sm')}
              data-testid="run-rerun-live-open"
            >
              {t('run.rerun.openLive')}
            </Link>
          }
        >
          <span className="font-mono text-xs text-fg-secondary">{rerun.live.runId}</span>
        </Notice>
      ) : null}
      {run.rerunOf !== null ? (
        <p className="text-sm text-fg-secondary" data-testid="run-rerun-compare-source">
          <CompareLink runId={run.id} otherId={run.rerunOf} />
        </p>
      ) : null}
      {rerun.failure ? (
        <div data-testid="run-rerun-error" data-refused={rerun.failure.refused ? 'true' : 'false'}>
          <Notice
            tone={rerun.failure.refused ? 'warning' : 'failure'}
            title={rerun.failure.message}
          >
            {rerun.failure.detail ? (
              <pre className="max-h-32 overflow-auto font-mono text-xs whitespace-pre-wrap">
                {rerun.failure.detail}
              </pre>
            ) : null}
          </Notice>
        </div>
      ) : null}
    </RunSection>
  );
}
