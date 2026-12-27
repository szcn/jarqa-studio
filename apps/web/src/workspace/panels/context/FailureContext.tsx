import type { Assertion, Evidence, RunStep } from '@studio/contracts';
import { ArrowLeftRight, FileImage, ListTree } from 'lucide-react';
import { useState } from 'react';
import { Badge, Button, StatusIndicator } from '../../../ds';
import { t } from '../../../i18n';
import { cx } from '../../../lib/cx';
import { ASSERTION_SOURCE, assertionInfo } from '../../../runs/status';
import { EvidenceBody } from '../evidence/EvidenceViewerPanel';
import { JsonValue } from '../evidence/shared';

export interface StepEvidence {
  /** Evidence recorded by the assertion's own step; what the assertion names comes first. */
  own: Evidence[];
  /** Evidence the assertion names that another step recorded (or that is not in the run's list). */
  foreign: number;
}

/**
 * The evidence a failure may be shown with: only what the SAME step recorded (acceptance 2).
 * `Assertion.evidenceIds` is not trusted on its own: each named piece is looked up and kept
 * only when its `stepId` is the assertion's; anything else is counted, never shown here.
 */
export function stepEvidence(
  assertion: Pick<Assertion, 'stepId' | 'evidenceIds'>,
  evidence: readonly Evidence[],
): StepEvidence {
  const byId = new Map(evidence.map((item) => [item.id, item]));
  const own: Evidence[] = [];
  let foreign = 0;
  for (const id of assertion.evidenceIds) {
    const item = byId.get(id);
    if (item !== undefined && item.stepId === assertion.stepId) own.push(item);
    else foreign += 1;
  }
  for (const item of evidence) {
    if (item.stepId === assertion.stepId && !own.includes(item)) own.push(item);
  }
  return { own, foreign };
}

const column = 'flex min-w-0 flex-col gap-1.5 rounded-sm border border-line bg-panel px-3 py-2.5';

/**
 * A failed assertion laid out to be read at once: expected | actual | the evidence of the
 * step that recorded it. Side by side when the panel is wide, one under the other when it is
 * narrow. Evidence of another step never appears; without any, the column says so.
 */
export function FailureContext({
  assertion,
  evidence,
  step,
  onOpenEvidence,
  onOpenStep,
  compact = false,
}: {
  assertion: Assertion;
  /** The run's evidence list; undefined while it is not read. */
  evidence: readonly Evidence[] | undefined;
  step?: RunStep;
  onOpenEvidence?: (evidence: Evidence) => void;
  onOpenStep?: (stepId: string) => void;
  /** Drawn under the assertion's own card, which already names it: only the step is repeated. */
  compact?: boolean;
}) {
  const found = evidence === undefined ? null : stepEvidence(assertion, evidence);
  const [pickedId, setPickedId] = useState<string | null>(null);
  const shown = found?.own.find((item) => item.id === pickedId) ?? found?.own[0] ?? null;
  const status = assertionInfo(assertion);
  const source = ASSERTION_SOURCE[assertion.source];

  return (
    <section
      data-testid="failure-context"
      data-assertion={assertion.id}
      data-step-id={assertion.stepId}
      aria-label={t('context.failure.label', { description: assertion.description })}
      className="@container flex min-w-0 flex-col gap-3"
    >
      <header className="flex min-w-0 flex-col gap-1.5">
        {compact ? null : (
          <div className="flex min-w-0 flex-wrap items-start justify-between gap-x-3 gap-y-1.5">
            <h4 className="min-w-0 text-sm font-semibold break-words text-fg">
              {assertion.description}
            </h4>
            <div className="flex flex-wrap items-center gap-2">
              <StatusIndicator tone={status.tone} label={t(status.labelKey)} />
              <Badge tone={source.tone}>{t(source.labelKey)}</Badge>
            </div>
          </div>
        )}
        <p className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-xs text-fg-muted">
          {compact ? null : (
            <span className="font-mono break-all" lang="en">
              {assertion.type}
            </span>
          )}
          <span data-testid="failure-step">
            {step
              ? t('evidence.stepNamed', { n: step.index + 1, title: step.title })
              : t('context.failure.stepId', { id: assertion.stepId })}
          </span>
          {onOpenStep ? (
            <Button
              size="sm"
              variant="ghost"
              icon={<ListTree className="size-3.5" aria-hidden="true" />}
              onClick={() => onOpenStep(assertion.stepId)}
            >
              {t('matrix.openStep')}
            </Button>
          ) : null}
        </p>
        {assertion.failureReason && !compact ? (
          <p className="text-sm break-words text-fg-body" data-testid="failure-reason">
            {t('matrix.failureReason', { reason: assertion.failureReason })}
          </p>
        ) : null}
      </header>

      <div className="grid min-w-0 grid-cols-2 items-start gap-3 @4xl:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_minmax(0,2fr)]">
        <div className={column} data-testid="failure-expected">
          <span className="kicker">{t('matrix.column.expected')}</span>
          <JsonValue value={assertion.expected} className="max-h-64" />
        </div>
        <div className={column} data-testid="failure-actual">
          <span className="kicker">{t('matrix.column.actual')}</span>
          <JsonValue value={assertion.actual} className="max-h-64" />
        </div>
        <div
          className={cx(column, 'col-span-2 @4xl:col-span-1')}
          data-testid="failure-evidence"
          data-count={found?.own.length}
        >
          <span className="kicker">{t('context.failure.evidence')}</span>
          {found === null ? (
            <p className="text-sm text-fg-muted" role="status">
              {t('context.failure.evidenceLoading')}
            </p>
          ) : (
            <>
              {found.own.length === 0 ? (
                <p className="text-sm text-fg-secondary" data-testid="failure-no-evidence">
                  {t('context.failure.noEvidence')}
                </p>
              ) : null}
              {found.foreign > 0 ? (
                <p className="text-xs text-fg-muted" data-testid="failure-foreign-evidence">
                  {t('context.failure.foreign', { count: found.foreign })}
                </p>
              ) : null}
              {found.own.length > 1 ? (
                <ul
                  className="flex min-w-0 flex-wrap gap-1.5"
                  aria-label={t('context.failure.evidenceList')}
                >
                  {found.own.map((item) => (
                    <li key={item.id}>
                      <Button
                        size="sm"
                        variant={item.id === shown?.id ? 'secondary' : 'ghost'}
                        aria-pressed={item.id === shown?.id}
                        data-evidence={item.id}
                        onClick={() => setPickedId(item.id)}
                      >
                        {t(`evidence.type.${item.type}`)}
                      </Button>
                    </li>
                  ))}
                </ul>
              ) : null}
              {shown === null ? null : (
                <div
                  className="flex min-w-0 flex-col gap-2"
                  data-testid="failure-evidence-item"
                  data-evidence={shown.id}
                  data-evidence-step={shown.stepId ?? ''}
                >
                  <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                    <span className="min-w-0 text-sm font-medium break-words text-fg">
                      {shown.title}
                    </span>
                    <Badge>{t(`evidence.type.${shown.type}`)}</Badge>
                    {shown.sensitive ? (
                      <Badge tone="warning">{t('evidence.sensitive.badge')}</Badge>
                    ) : null}
                    {onOpenEvidence ? (
                      <Button
                        size="sm"
                        variant="ghost"
                        icon={
                          shown.type === 'http_exchange' ? (
                            <ArrowLeftRight className="size-3.5" aria-hidden="true" />
                          ) : (
                            <FileImage className="size-3.5" aria-hidden="true" />
                          )
                        }
                        onClick={() => onOpenEvidence(shown)}
                      >
                        {t('matrix.openEvidenceTyped', { type: t(`evidence.type.${shown.type}`) })}
                      </Button>
                    ) : null}
                  </div>
                  <EvidenceBody key={shown.id} evidence={shown} />
                </div>
              )}
            </>
          )}
        </div>
      </div>
    </section>
  );
}
