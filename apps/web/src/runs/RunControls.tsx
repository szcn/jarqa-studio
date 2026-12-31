import type { TestRun } from '@studio/contracts';
import { Pause, Play, Square } from 'lucide-react';
import { useId, useState } from 'react';
import { InlineConfirm, Notice } from '../agents/parts';
import { queryClient } from '../api/queries';
import { runKeys } from '../api/runQueries';
import { testRunsApi } from '../api/testRuns';
import { useStudioRole } from '../deploy/useDeploymentFacts';
import { Button } from '../ds';
import { t, type MessageKey } from '../i18n';
import { describeControlFailure, type ControlFailure } from './model';
import { runControls } from './status';

/** Puts the run a control answered with into the cache; the events refresh the rest. */
export function applyRun(run: TestRun): void {
  queryClient.setQueryData(runKeys.detail(run.id), (old: { run: TestRun } | undefined) =>
    old === undefined ? old : { ...old, run },
  );
  void queryClient.invalidateQueries({ queryKey: runKeys.detail(run.id) });
  void queryClient.invalidateQueries({ queryKey: runKeys.lists });
}

const PAUSE_REASON: Partial<Record<TestRun['state'], MessageKey>> = {
  created: 'run.controls.pauseReason.created',
  preparing: 'run.controls.pauseReason.preparing',
  waiting_for_input: 'run.controls.pauseReason.waiting_for_input',
};

type Action = 'pause' | 'resume' | 'stop';

/**
 * Pause / resume / stop. Which buttons are enabled follows `runControls`; the server still
 * decides, and a refusal (409) is shown with the server's own reason. Stop asks first, inside
 * the page. A control that cannot apply now stays visible and says why.
 */
export function RunControls({ run, online }: { run: TestRun; online: boolean }) {
  const can = runControls(run);
  const [busy, setBusy] = useState<Action | null>(null);
  const [confirming, setConfirming] = useState(false);
  /**
   * Stop was asked for. The server may take a while to end the run (a bridged mobile run waits
   * for an app installation on the person's computer to finish), and its answer may still show a
   * live run: from the request until the run has ended (the controls then go away) or the
   * request fails, the control says so and cannot be pressed again.
   */
  const [stopping, setStopping] = useState(false);
  const [failure, setFailure] = useState<ControlFailure | null>(null);
  const reasonId = useId();
  // K-429: with roles on an administrator stops somebody else's run and does nothing else to it
  // (the server refuses pause and resume there), so only "Durdur" is drawn. Without roles the
  // controls are as before.
  const stopOnly = useStudioRole() === 'admin' && run.owner !== undefined;

  if (!can.stop) return null;

  async function act(action: Action) {
    if (action === 'stop') {
      if (stopping) return;
      setStopping(true);
    }
    setBusy(action);
    setFailure(null);
    try {
      applyRun((await testRunsApi[action](run.id)).run);
      if (action === 'stop') setConfirming(false);
    } catch (error) {
      if (action === 'stop') setStopping(false);
      setFailure(describeControlFailure(error));
      // The state the refusal was about may be older than the server's: read it again.
      void queryClient.invalidateQueries({ queryKey: runKeys.detail(run.id) });
    } finally {
      setBusy(null);
    }
  }

  const pending = run.pausePending && run.state !== 'paused';
  const pauseReason = can.pause
    ? null
    : pending
      ? t('run.controls.pausePending')
      : run.state === 'paused'
        ? null
        : t(PAUSE_REASON[run.state] ?? 'run.controls.pauseUnavailable');

  return (
    <div
      role="group"
      aria-label={t('run.controls.label')}
      data-testid="run-controls"
      data-stop-only={stopOnly ? 'true' : undefined}
      className="flex min-w-0 flex-col gap-2"
    >
      <div className="flex flex-wrap items-center gap-2">
        {can.resume && !stopOnly ? (
          <Button
            icon={<Play className="size-3.5" aria-hidden="true" />}
            loading={busy === 'resume'}
            disabled={!online || busy !== null || stopping}
            onClick={() => void act('resume')}
            data-testid="run-resume"
          >
            {t(pending ? 'run.controls.cancelPause' : 'run.controls.resume')}
          </Button>
        ) : null}
        {run.state === 'paused' || stopOnly ? null : (
          <Button
            icon={<Pause className="size-3.5" aria-hidden="true" />}
            loading={busy === 'pause'}
            disabled={!online || !can.pause || busy !== null || stopping}
            aria-describedby={pauseReason ? reasonId : undefined}
            onClick={() => void act('pause')}
            data-testid="run-pause"
          >
            {t('run.controls.pause')}
          </Button>
        )}
        <Button
          variant="danger"
          icon={<Square className="size-3.5" aria-hidden="true" />}
          loading={stopping}
          disabled={!online || confirming || busy !== null}
          onClick={() => {
            setFailure(null);
            setConfirming(true);
          }}
          data-testid="run-stop"
          data-state={stopping ? 'stopping' : 'idle'}
        >
          {t(stopping ? 'run.controls.stopping' : 'run.controls.stop')}
        </Button>
      </div>
      {pauseReason && !stopOnly ? (
        <p
          id={reasonId}
          className="max-w-[52ch] text-xs text-pretty text-fg-secondary"
          data-testid="run-pause-reason"
        >
          {pauseReason}
        </p>
      ) : null}
      {confirming ? (
        <InlineConfirm
          testId="run-stop-confirm"
          danger
          busy={busy === 'stop'}
          title={t('run.controls.stopConfirmTitle')}
          body={t('run.controls.stopConfirmBody')}
          confirmLabel={t(stopping ? 'run.controls.stopping' : 'run.controls.stopAccept')}
          onConfirm={() => void act('stop')}
          onCancel={() => setConfirming(false)}
        />
      ) : null}
      {failure ? (
        <div data-testid="run-control-error" data-refused={failure.refused ? 'true' : 'false'}>
          <Notice tone={failure.refused ? 'warning' : 'failure'} title={failure.message}>
            {failure.detail ? (
              <pre className="max-h-32 overflow-auto font-mono text-xs whitespace-pre-wrap">
                {failure.detail}
              </pre>
            ) : null}
          </Notice>
        </div>
      ) : null}
    </div>
  );
}
