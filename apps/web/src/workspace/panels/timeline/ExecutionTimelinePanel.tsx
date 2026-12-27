import { isRunTerminal, type RunStep } from '@studio/contracts';
import { ArrowDown, ChartGantt } from 'lucide-react';
import { memo, useCallback, useLayoutEffect, useMemo, useReducer, useRef, useState } from 'react';
import { useRunSteps, useTestRun } from '../../../api/runQueries';
import {
  INITIAL_SCROLL_LOCK,
  isNearBottom,
  listChange,
  scrollLockReducer,
} from '../../../chat/scroll';
import { Badge, Button, Select, StatusIndicator, toast, Tooltip } from '../../../ds';
import { t, type MessageKey } from '../../../i18n';
import { cx } from '../../../lib/cx';
import { formatDuration, formatNumber, formatTime } from '../../../lib/format';
import { STEP_STATUS } from '../../../runs/status';
import { openRunPanel } from '../../../runs/workspace';
import type { WorkspacePanelProps } from '../../registry';
import { usePanelWorkspace } from '../../store';
import { PanelError, PanelLoading, PanelMessage } from '../parts';

const ALL_CASES = '__all__';

/** "840 ms", "1,2 sn", then the shared compact form ("3 dk 5 sn"). */
export function stepDuration(ms: number): string {
  if (ms < 1000) return t('timeline.milliseconds', { value: formatNumber(ms) });
  if (ms < 10_000) return t('timeline.seconds', { value: formatNumber(Math.round(ms / 100) / 10) });
  return formatDuration(ms);
}

/** How many steps are in the page at a time; the rest are drawn when asked for. */
export const TIMELINE_WINDOW = 120;

/**
 * The part of a long step list that is drawn (bounded memory, FAZ 5). A working run shows its
 * end and slides with it; a finished one starts at the top. `limit` grows by a window each
 * time the reader asks for more, and a step the panel was pointed at is always inside.
 */
export function stepWindow(
  count: number,
  options: { live: boolean; limit: number; targetIndex?: number },
): { from: number; to: number } {
  const { live, limit, targetIndex = -1 } = options;
  let from = live ? Math.max(0, count - limit) : 0;
  let to = live ? count : Math.min(count, limit);
  if (targetIndex >= 0 && targetIndex < count) {
    from = Math.min(from, Math.max(0, targetIndex - 10));
    to = Math.max(to, Math.min(count, targetIndex + 11));
  }
  return { from, to };
}

export type StepDestination =
  | { kind: 'evidence_viewer'; target: { runId: string; evidenceId: string; stepId: string } }
  | { kind: 'test_matrix'; target: { runId: string; caseId: string } };

/**
 * Where a click on a step leads. A step that checked something opens its test's assertions;
 * any other step opens its first piece of evidence, or its test's assertions when it left
 * none. A step with neither (a control step outside a test) leads nowhere and is not a button.
 */
export function stepDestination(
  step: Pick<RunStep, 'id' | 'runId' | 'caseId' | 'kind' | 'evidenceIds'>,
): StepDestination | null {
  const matrix: StepDestination | null =
    step.caseId === null
      ? null
      : { kind: 'test_matrix', target: { runId: step.runId, caseId: step.caseId } };
  const first = step.evidenceIds[0];
  const evidence: StepDestination | null =
    first === undefined ? null : evidenceDestination(step, first);
  if (step.kind === 'assertion' || step.kind === 'verification') return matrix ?? evidence;
  return evidence ?? matrix;
}

const evidenceDestination = (
  step: Pick<RunStep, 'id' | 'runId'>,
  evidenceId: string,
): StepDestination => ({
  kind: 'evidence_viewer',
  target: { runId: step.runId, evidenceId, stepId: step.id },
});

/**
 * `execution_timeline` panel. Target: `runId`, optionally `caseId` (only that test's steps)
 * and `stepId` (that step is brought into view and marked).
 *
 * Every step the server recorded, oldest first: what was done, with which tool, by which agent,
 * how long it took, and its technical error if it had one. While the run works the list stays
 * at its end; scrolling up holds it in place until the reader returns.
 */
export default function ExecutionTimelinePanel({ panel }: WorkspacePanelProps) {
  const { runId, caseId, stepId } = panel.target;
  if (runId === undefined) {
    return <PanelMessage icon={<ChartGantt aria-hidden="true" />} title={t('timeline.noRun')} />;
  }
  // Another run or test (the run screen points an open tab at a new target) starts afresh.
  return (
    <Timeline key={`${runId}:${caseId ?? ''}`} runId={runId} caseId={caseId} stepId={stepId} />
  );
}

function Timeline({ runId, caseId, stepId }: { runId: string; caseId?: string; stepId?: string }) {
  const store = usePanelWorkspace();
  const [filter, setFilter] = useState(caseId ?? ALL_CASES);
  const selectedCase = filter === ALL_CASES ? undefined : filter;
  const detail = useTestRun(runId);
  const steps = useRunSteps(runId, { caseId: selectedCase });

  const cases = detail.data?.cases;
  const caseTitles = useMemo(
    () => new Map((cases ?? []).map((testCase) => [testCase.id, testCase.title])),
    [cases],
  );
  const options = useMemo(() => {
    const list = [{ value: ALL_CASES, label: t('timeline.allCases') }];
    for (const testCase of cases ?? []) list.push({ value: testCase.id, label: testCase.title });
    // A test named by the panel's target that the run detail does not (yet) list.
    if (selectedCase !== undefined && !caseTitles.has(selectedCase))
      list.push({ value: selectedCase, label: selectedCase });
    return list;
  }, [cases, caseTitles, selectedCase]);

  const open = useCallback(
    (destination: StepDestination) => {
      if (openRunPanel(store, destination.kind, destination.target) === null)
        toast({ tone: 'warning', title: t('chat.parts.panelLimit') });
    },
    [store],
  );

  const runState = detail.data?.run.state;
  const live = runState !== undefined && !isRunTerminal(runState);
  const items = steps.data;
  const [limit, setLimit] = useState(TIMELINE_WINDOW);
  const range = useMemo(
    () =>
      stepWindow(items?.length ?? 0, {
        live,
        limit,
        targetIndex:
          stepId === undefined ? -1 : (items?.findIndex((step) => step.id === stepId) ?? -1),
      }),
    [items, live, limit, stepId],
  );
  const drawn = useMemo(() => items?.slice(range.from, range.to), [items, range]);
  // One more window beyond what is drawn now (a targeted step may already have widened it).
  const more = () => setLimit(range.to - range.from + TIMELINE_WINDOW);

  /* ---- Scrolling: stay at the end while the run works, unless the reader scrolled up ---- */
  const scroller = useRef<HTMLDivElement>(null);
  const [lock, dispatch] = useReducer(scrollLockReducer, INITIAL_SCROLL_LOCK);
  const previousIds = useRef<string[] | null>(null);
  const placedFor = useRef<string | null>(null);

  const toEnd = useCallback(() => {
    const element = scroller.current;
    if (element) element.scrollTop = element.scrollHeight;
    dispatch({ type: 'jump' });
  }, []);

  useLayoutEffect(() => {
    const element = scroller.current;
    if (!element || items === undefined || runState === undefined) return;
    const ids = items.map((step) => step.id);
    const placement = `${filter}:${stepId ?? ''}`;
    const before = previousIds.current;
    previousIds.current = ids;
    if (placedFor.current !== placement) {
      // First placement of this list: the step asked for, the end of a working run, or the top.
      placedFor.current = placement;
      const asked =
        stepId === undefined
          ? null
          : element.querySelector(`[data-step-id="${CSS.escape(stepId)}"]`);
      if (asked) {
        asked.scrollIntoView({ block: 'center' });
        dispatch({ type: 'viewport', nearBottom: false });
      } else if (live) {
        element.scrollTop = element.scrollHeight;
        dispatch({ type: 'jump' });
      } else {
        element.scrollTop = 0;
        dispatch({ type: 'viewport', nearBottom: false });
      }
      return;
    }
    if (lock.pinned) {
      element.scrollTop = element.scrollHeight;
      return;
    }
    const added = before === null ? 0 : listChange(before, ids).appended;
    if (added > 0) dispatch({ type: 'appended', count: added, own: false });
    // `lock.pinned` is read, not watched: this runs when the list changes, not on every scroll.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [items, runState, filter, stepId]);

  const onScroll = useCallback(() => {
    const element = scroller.current;
    if (element) dispatch({ type: 'viewport', nearBottom: isNearBottom(element) });
  }, []);

  if (items === undefined || detail.data === undefined) {
    const error = steps.error ?? detail.error;
    if (error === null) return <PanelLoading />;
    return (
      <PanelError
        error={error}
        onRetry={() => {
          void steps.refetch();
          void detail.refetch();
        }}
      />
    );
  }

  return (
    <div data-testid="execution-timeline" className="flex h-full min-h-64 flex-col">
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-line-subtle px-4 py-2">
        <Select
          value={filter}
          onValueChange={setFilter}
          options={options}
          aria-label={t('timeline.caseFilter')}
          data-testid="timeline-case-filter"
          className="max-w-full min-w-0"
        />
        <span className="font-mono text-xs text-fg-muted" data-testid="timeline-count">
          {t('timeline.stepCount', { count: formatNumber(items.length) })}
        </span>
      </div>
      <div className="relative min-h-0 flex-1">
        <div
          ref={scroller}
          onScroll={onScroll}
          tabIndex={0}
          role="group"
          aria-label={t('timeline.label')}
          data-testid="timeline-scroller"
          data-pinned={lock.pinned}
          className="absolute inset-0 overflow-y-auto"
        >
          {items.length === 0 ? (
            <p className="p-6 text-sm text-fg-muted" data-testid="timeline-empty">
              {t('timeline.empty')}
            </p>
          ) : (
            <ol className="flex flex-col px-4 py-1" data-testid="timeline-steps">
              {range.from > 0 ? (
                <li className="flex flex-wrap items-center gap-2 border-b border-line-subtle py-2 text-xs text-fg-secondary">
                  <span data-testid="timeline-hidden-before">
                    {t('context.timeline.hiddenBefore', { count: formatNumber(range.from) })}
                  </span>
                  <Button size="sm" onClick={more} data-testid="timeline-older">
                    {t('context.timeline.older')}
                  </Button>
                </li>
              ) : null}
              {(drawn ?? []).map((step) => (
                <StepRow
                  key={step.id}
                  step={step}
                  caseTitle={
                    selectedCase !== undefined
                      ? null
                      : step.caseId === null
                        ? t('timeline.outsideCase')
                        : (caseTitles.get(step.caseId) ?? null)
                  }
                  marked={step.id === stepId}
                  onOpen={open}
                />
              ))}
              {range.to < items.length ? (
                <li className="flex flex-wrap items-center gap-2 py-2 text-xs text-fg-secondary">
                  <span data-testid="timeline-hidden-after">
                    {t('context.timeline.hiddenAfter', {
                      count: formatNumber(items.length - range.to),
                    })}
                  </span>
                  <Button size="sm" onClick={more} data-testid="timeline-newer">
                    {t('context.timeline.newer')}
                  </Button>
                </li>
              ) : null}
            </ol>
          )}
        </div>
        {live && !lock.pinned && items.length > 0 ? (
          <div className="pointer-events-none absolute inset-x-0 bottom-3 flex justify-center">
            <Button
              size="sm"
              onClick={toEnd}
              icon={<ArrowDown className="size-3.5" aria-hidden="true" />}
              className="pointer-events-auto shadow-popup"
              data-testid="timeline-follow"
            >
              {lock.unseen > 0
                ? t('timeline.followNew', { count: formatNumber(lock.unseen) })
                : t('timeline.follow')}
            </Button>
          </div>
        ) : null}
      </div>
    </div>
  );
}

const StepRow = memo(function StepRow({
  step,
  caseTitle,
  marked,
  onOpen,
}: {
  step: RunStep;
  caseTitle: string | null;
  marked: boolean;
  onOpen(destination: StepDestination): void;
}) {
  const status = STEP_STATUS[step.status];
  const destination = stepDestination(step);
  const number = t('timeline.stepNumber', { n: step.index + 1 });
  const heading = (
    <>
      <span className="shrink-0 font-mono text-xs text-fg-muted">{step.index + 1}</span>
      <span className="min-w-0 flex-1 text-sm font-medium break-words text-fg">
        <span className="sr-only">{number}: </span>
        {step.title === '' ? step.tool : step.title}
      </span>
    </>
  );
  const assertions =
    step.caseId !== null && destination?.kind !== 'test_matrix'
      ? ({
          kind: 'test_matrix',
          target: { runId: step.runId, caseId: step.caseId },
        } satisfies StepDestination)
      : null;
  // The first piece of evidence is the row's own click when the row opens evidence.
  const extraEvidence =
    destination?.kind === 'evidence_viewer' ? step.evidenceIds.slice(1) : step.evidenceIds;
  const offset = step.evidenceIds.length - extraEvidence.length;

  return (
    <li
      data-testid="timeline-step"
      data-step-id={step.id}
      data-status={step.status}
      aria-current={marked ? 'step' : undefined}
      className={cx(
        'flex flex-col gap-1.5 border-b border-line-subtle py-2.5 [contain-intrinsic-size:auto_calc(var(--spacing)*16)] [content-visibility:auto] last:border-b-0',
        marked && '-mx-2 rounded-sm bg-brand-soft px-2',
      )}
    >
      <div className="flex items-start justify-between gap-3">
        {destination === null ? (
          <div className="flex min-w-0 flex-1 items-baseline gap-2">{heading}</div>
        ) : (
          <button
            type="button"
            onClick={() => onOpen(destination)}
            title={t(
              destination.kind === 'evidence_viewer'
                ? 'timeline.openEvidence'
                : 'timeline.openAssertions',
            )}
            data-testid="timeline-step-open"
            data-opens={destination.kind}
            className="-mx-1 flex min-w-0 flex-1 items-baseline gap-2 rounded-xs px-1 text-left hover:bg-hover"
          >
            {heading}
          </button>
        )}
        <StatusIndicator
          tone={status.tone}
          label={t(status.labelKey)}
          pulse={step.status === 'running'}
        />
      </div>
      <p className="flex flex-wrap items-center gap-x-2 gap-y-1 pl-5 text-xs text-fg-muted">
        <time dateTime={step.startedAt} className="font-mono">
          {formatTime(new Date(step.startedAt))}
        </time>
        <Badge>{t(`timeline.stepKind.${step.kind}` as MessageKey)}</Badge>
        <span>
          <span className="sr-only">{t('timeline.tool')}: </span>
          <span className="font-mono break-all text-fg-secondary">{step.tool}</span>
        </span>
        {step.durationMs === null ? null : (
          <span data-testid="timeline-step-duration">
            <span className="sr-only">{t('timeline.duration')}: </span>
            {stepDuration(step.durationMs)}
          </span>
        )}
        {step.agentId === null ? null : (
          <span>
            {t('timeline.agent')}: <span className="font-mono">{step.agentId}</span>
          </span>
        )}
        {caseTitle === null ? null : <span className="break-words">· {caseTitle}</span>}
        {step.brittle ? (
          <Tooltip content={t('timeline.brittleHint')}>
            <span tabIndex={0} className="rounded-xs">
              <Badge tone="warning">{t('timeline.brittle')}</Badge>
            </span>
          </Tooltip>
        ) : null}
      </p>
      {step.error === null ? null : (
        <p
          data-testid="timeline-step-error"
          className="ml-5 rounded-xs border border-line bg-warning-soft px-2 py-1 text-xs break-words whitespace-pre-wrap text-fg"
        >
          {t('timeline.technicalError', { message: step.error })}
        </p>
      )}
      {assertions === null && extraEvidence.length === 0 ? null : (
        <div className="flex flex-wrap gap-1.5 pl-2.5">
          {extraEvidence.map((evidenceId, index) => (
            <Button
              key={evidenceId}
              size="sm"
              variant="ghost"
              onClick={() => onOpen(evidenceDestination(step, evidenceId))}
              data-testid="timeline-step-evidence"
            >
              {t('timeline.evidenceNumber', { n: index + offset + 1 })}
            </Button>
          ))}
          {assertions === null ? null : (
            <Button
              size="sm"
              variant="ghost"
              onClick={() => onOpen(assertions)}
              data-testid="timeline-step-assertions"
            >
              {t('timeline.openAssertions')}
            </Button>
          )}
        </div>
      )}
    </li>
  );
});
