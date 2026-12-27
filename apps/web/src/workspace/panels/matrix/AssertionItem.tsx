import type { Assertion, Evidence } from '@studio/contracts';
import { ArrowLeftRight, Columns3, FileImage, ListTree } from 'lucide-react';
import type { ReactNode } from 'react';
import { Badge, Button, StatusIndicator } from '../../../ds';
import { t } from '../../../i18n';
import { cx } from '../../../lib/cx';
import { ASSERTION_SOURCE, assertionInfo } from '../../../runs/status';
import { JsonValue } from '../evidence/shared';

export interface AssertionItemProps {
  assertion: Assertion;
  /** Metadata of the run's evidence by id, to name each link by its type; may be incomplete. */
  evidenceById?: ReadonlyMap<string, Evidence>;
  /** Opens one of the assertion's evidence; `evidence` is its metadata when it is known. */
  onOpenEvidence?: (evidenceId: string, evidence: Evidence | undefined) => void;
  /** Opens the step that recorded the assertion. */
  onOpenStep?: (stepId: string) => void;
  /**
   * Given: an assertion that did not pass offers "hatayı incele" (expected, actual and the
   * step's evidence side by side); `inspected` says that view is open, and it is `children`.
   */
  onInspect?: (assertion: Assertion) => void;
  inspected?: boolean;
  children?: ReactNode;
}

/**
 * One recorded assertion: what was checked, the expected and the observed value, the result
 * and who says so. A measured assertion and the model's judgement never look alike: the
 * judgement carries the `ai` tone and its own sentence whatever its status is. `error` is told
 * apart from `failed`: nothing was measured, so it is neither a pass nor a product defect.
 */
export function AssertionItem({
  assertion,
  evidenceById,
  onOpenEvidence,
  onOpenStep,
  onInspect,
  inspected = false,
  children,
}: AssertionItemProps) {
  const status = assertionInfo(assertion);
  const source = ASSERTION_SOURCE[assertion.source];
  const ai = assertion.source === 'ai_judgement';
  const inspectable =
    onInspect !== undefined && (assertion.status === 'failed' || assertion.status === 'error');
  return (
    <li
      data-assertion={assertion.id}
      data-status={assertion.status}
      data-source={assertion.source}
      className={cx(
        'flex min-w-0 flex-col gap-2 rounded-sm border bg-panel px-3 py-2.5',
        ai ? 'border-ai-line' : 'border-line',
      )}
    >
      <div className="flex flex-wrap items-start justify-between gap-x-3 gap-y-1.5">
        <p className="min-w-0 text-sm font-medium break-words text-fg">{assertion.description}</p>
        <div className="flex flex-wrap items-center gap-2">
          <StatusIndicator
            tone={status.tone}
            label={t(status.labelKey)}
            data-testid="assertion-status"
          />
          <Badge tone={source.tone}>{t(source.labelKey)}</Badge>
        </div>
      </div>
      <p className="font-mono text-xs break-all text-fg-muted" lang="en">
        {assertion.type}
      </p>
      <dl className="grid min-w-0 grid-cols-1 gap-2 @md:grid-cols-2">
        {(
          [
            ['matrix.column.expected', assertion.expected, 'expected'],
            ['matrix.column.actual', assertion.actual, 'actual'],
          ] as const
        ).map(([key, value, name]) => (
          <div
            key={name}
            data-testid={`assertion-${name}`}
            className="flex min-w-0 flex-col gap-1 rounded-xs border border-line-subtle bg-sunken px-2 py-1.5"
          >
            <dt className="kicker">{t(key)}</dt>
            <dd className="min-w-0">
              <JsonValue value={value} />
            </dd>
          </div>
        ))}
      </dl>
      {assertion.failureReason ? (
        <p className="text-sm break-words text-fg-body" data-testid="assertion-reason">
          {t('matrix.failureReason', { reason: assertion.failureReason })}
        </p>
      ) : null}
      {assertion.status === 'error' ? (
        <p className="text-xs break-words text-fg-secondary" data-testid="assertion-error-hint">
          {t('matrix.statusHint.error')}
        </p>
      ) : null}
      {ai ? (
        <p className="text-xs break-words text-ai" data-testid="assertion-ai-hint">
          {t('matrix.sourceHint.ai_judgement')}
        </p>
      ) : null}
      {onOpenEvidence || onOpenStep || inspectable ? (
        <div className="flex flex-wrap items-center gap-1.5">
          {inspectable ? (
            <Button
              size="sm"
              aria-expanded={inspected}
              data-testid="assertion-inspect"
              icon={<Columns3 className="size-3.5" aria-hidden="true" />}
              onClick={() => onInspect(assertion)}
            >
              {t(inspected ? 'context.failure.close' : 'context.failure.inspect')}
            </Button>
          ) : null}
          {onOpenEvidence
            ? assertion.evidenceIds.map((evidenceId) => {
                const evidence = evidenceById?.get(evidenceId);
                const http = evidence?.type === 'http_exchange';
                const Icon = http ? ArrowLeftRight : FileImage;
                return (
                  <Button
                    key={evidenceId}
                    size="sm"
                    data-evidence={evidenceId}
                    icon={<Icon className="size-3.5" aria-hidden="true" />}
                    onClick={() => onOpenEvidence(evidenceId, evidence)}
                  >
                    {evidence
                      ? t('matrix.openEvidenceTyped', { type: t(`evidence.type.${evidence.type}`) })
                      : t('matrix.openEvidence')}
                  </Button>
                );
              })
            : null}
          {assertion.evidenceIds.length === 0 ? (
            <span className="text-xs text-fg-muted">{t('matrix.noEvidence')}</span>
          ) : null}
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
        </div>
      ) : null}
      {children}
    </li>
  );
}
