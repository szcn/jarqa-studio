import type { RunStep } from '@studio/contracts';
import { useRunSteps, useTestRun } from '../../../api/runQueries';
import { Badge, StatusIndicator } from '../../../ds';
import { t, type MessageKey } from '../../../i18n';
import { formatTime } from '../../../lib/format';
import { stepText } from '../../../lib/stepText';
import { RunControls } from '../../../runs/RunControls';
import { STEP_STATUS, runControls } from '../../../runs/status';
import { isOnline } from '../../../connection/machine';
import { useConnection } from '../../../connection/monitor';
import { runWorkspace, usePanelWorkspace } from '../../store';

export type StepRole = 'target' | 'active' | 'last';

/**
 * The step a run view is about: the one the panel was pointed at, else the step that is
 * running, else the newest recorded one. `kinds` narrows the fallback to the steps a view can
 * show (a browser view is not "about" an HTTP step).
 */
export function pickStep(
  steps: readonly RunStep[],
  stepId?: string,
  kinds?: readonly RunStep['kind'][],
): { step: RunStep; role: StepRole } | null {
  if (stepId !== undefined) {
    const target = steps.find((step) => step.id === stepId);
    if (target) return { step: target, role: 'target' };
  }
  const pool = kinds === undefined ? steps : steps.filter((step) => kinds.includes(step.kind));
  for (let index = pool.length - 1; index >= 0; index -= 1) {
    if (pool[index]!.status === 'running') return { step: pool[index]!, role: 'active' };
  }
  const last = pool.at(-1);
  return last === undefined ? null : { step: last, role: 'last' };
}

const ROLE_TEXT: Record<StepRole, MessageKey> = {
  target: 'context.step.target',
  active: 'context.step.active',
  last: 'context.step.last',
};

/**
 * Which step this is, with its tool, state and agent, and (outside the run screen, which has
 * its own) the run's pause / resume / stop controls. Everything is the server's record: the
 * steps of the run and the run's own `currentStep` while the list is not read yet. Draws
 * nothing when the run has no step to name.
 */
export function ActiveStep({
  runId,
  stepId,
  kinds,
  strict = false,
}: {
  runId: string;
  stepId?: string;
  kinds?: readonly RunStep['kind'][];
  /** Only the step named by `stepId`: a view about one past step never falls back to another. */
  strict?: boolean;
}) {
  const store = usePanelWorkspace();
  const online = useConnection(isOnline);
  const detail = useTestRun(runId);
  const steps = useRunSteps(runId);
  const run = detail.data?.run;
  const found = steps.data ? pickStep(steps.data, stepId, kinds) : null;
  const picked = strict && found?.role !== 'target' ? null : found;
  // The run screen shows the controls in its status bar; a second set there would be noise.
  const controls = run !== undefined && store !== runWorkspace && runControls(run).stop;
  const fallback = picked === null && !strict ? (run?.currentStep ?? null) : null;
  if (picked === null && fallback === null && !controls) return null;

  const step = picked?.step;
  const status = step ? STEP_STATUS[step.status] : null;
  const caseTitle =
    step === undefined || step.caseId === null
      ? null
      : (detail.data?.cases.find((item) => item.id === step.caseId)?.title ?? null);

  return (
    <div
      data-testid="active-step"
      data-step-id={step?.id}
      data-role={picked?.role ?? 'run'}
      className="flex min-w-0 flex-col gap-2 rounded-sm border border-line bg-panel px-3 py-2"
    >
      {/*
        The controls come FIRST: the lines about the step below change with every step (another
        title, another test name, one line or two), and controls under them moved while the user
        was reaching for "stop" or its confirmation (#139). Nothing above them depends on a step.
      */}
      {controls && run ? <RunControls run={run} online={online} /> : null}
      {step && status ? (
        <>
          <div className="flex min-w-0 flex-wrap items-start justify-between gap-x-3 gap-y-1">
            <p className="min-w-0 text-sm break-words text-fg">
              <span className="kicker mr-2">{t(ROLE_TEXT[picked.role])}</span>
              <span className="font-mono text-xs text-fg-muted">
                {t('timeline.stepNumber', { n: step.index + 1 })}
              </span>{' '}
              <span
                className="font-medium [overflow-wrap:anywhere]"
                data-testid="active-step-title"
                title={step.title || undefined}
              >
                {step.title === '' ? step.tool : stepText(step.title)}
              </span>
            </p>
            <StatusIndicator
              tone={status.tone}
              label={t(status.labelKey)}
              pulse={step.status === 'running'}
            />
          </div>
          <p className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-xs text-fg-muted">
            <Badge>{t(`timeline.stepKind.${step.kind}` as MessageKey)}</Badge>
            <span className="font-mono break-all text-fg-secondary" data-testid="active-step-tool">
              {step.tool}
            </span>
            <time dateTime={step.startedAt} className="font-mono">
              {formatTime(new Date(step.startedAt))}
            </time>
            {step.agentId === null ? null : (
              <span>
                {t('timeline.agent')}: <span className="font-mono">{step.agentId}</span>
              </span>
            )}
            {caseTitle === null ? null : <span className="break-words">· {caseTitle}</span>}
          </p>
        </>
      ) : fallback !== null ? (
        <p className="min-w-0 text-sm break-words text-fg">
          <span className="kicker mr-2">{t('context.step.active')}</span>
          <span
            className="font-medium [overflow-wrap:anywhere]"
            data-testid="active-step-title"
            title={fallback ?? undefined}
          >
            {stepText(fallback)}
          </span>
        </p>
      ) : null}
    </div>
  );
}
