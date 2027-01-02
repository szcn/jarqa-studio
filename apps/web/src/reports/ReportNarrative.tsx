import type { NarrativeStatement, RunNarrative } from '@studio/contracts';
import { Sparkles } from 'lucide-react';
import { useRef, useState } from 'react';
import { readFailureText } from '../api/readFailure';
import { Badge, Button, Skeleton, Spinner } from '../ds';
import { t } from '../i18n';
import { formatDateTime } from '../lib/format';
import { describeControlFailure } from '../runs/model';
import { EvidenceLink } from './parts';
import { brandCase } from '../lib/brandCase';

function Statements({
  title,
  statements,
  testId,
}: {
  title: string;
  statements: readonly NarrativeStatement[];
  testId: string;
}) {
  if (statements.length === 0) return null;
  return (
    <div className="flex min-w-0 flex-col gap-2" data-testid={testId}>
      <h3 className="kicker">{brandCase(title)}</h3>
      <ul className="flex min-w-0 flex-col gap-3">
        {statements.map((statement, index) => (
          <li key={index} className="flex min-w-0 flex-col gap-1" data-testid="report-statement">
            {/* Plain text only: a narrative is never rendered as HTML or Markdown. */}
            <p className="text-sm text-pretty break-words whitespace-pre-line text-fg-body">
              {statement.text}
            </p>
            <ul
              className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1"
              aria-label={t('report.narrative.references')}
            >
              {statement.citations.map((citation) => (
                <li
                  key={`${citation.kind}:${citation.id}`}
                  className="flex min-w-0 flex-wrap items-center gap-1.5 text-xs text-fg-secondary"
                  data-testid="report-citation"
                  data-kind={citation.kind}
                  data-id={citation.id}
                >
                  <span className="text-fg-muted">
                    {t(`report.narrative.citation.${citation.kind}`)}
                  </span>
                  {citation.kind === 'evidence' ? (
                    <EvidenceLink evidenceId={citation.id} />
                  ) : (
                    <span className="min-w-0 break-words text-fg-body">{citation.label}</span>
                  )}
                </li>
              ))}
            </ul>
            {statement.droppedCitations > 0 ? (
              <p className="text-xs text-fg-muted">
                {t('report.narrative.droppedCitations', { count: statement.droppedCitations })}
              </p>
            ) : null}
          </li>
        ))}
      </ul>
    </div>
  );
}

export interface NarrativeRead {
  /** Undefined until the first answer. */
  data: RunNarrative | undefined;
  isError: boolean;
  error: unknown;
  refetch(): void;
}

export interface NarrativeRequest {
  /** Sends the request: a real model call. */
  generate(): void;
  isPending: boolean;
  /** The request itself was refused or failed (not: the narrative failed). */
  error: unknown;
}

/**
 * Claude's reading of the report, in a box of its own that looks like nothing else on the
 * page (the `ai` tone). Every statement carries the records it refers to; the server keeps no
 * statement without one. The box has five states (`NarrativeStatus`) and says each plainly;
 * an earlier narrative stays on screen while a new one is written and when writing it fails.
 * Writing a narrative is a real model call that counts against the quota: the button asks
 * first, in place. It stays open when the provider cannot be used (`provider_unavailable`):
 * asking is always allowed, and the server answers `provider_unavailable` again with its
 * reason while the provider is still away. Nothing above this box depends on it.
 */
export function ReportNarrative({
  narrative,
  request,
  online,
}: {
  narrative: NarrativeRead;
  request: NarrativeRequest;
  online: boolean;
}) {
  const [confirming, setConfirming] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  // The confirmation is in place, not a dialog: leaving it hands the focus back to the button.
  const closeConfirm = () => {
    setConfirming(false);
    requestAnimationFrame(() => trigger.current?.focus());
  };
  const data = narrative.data;
  const status = data?.status ?? null;
  const unavailable = status === 'provider_unavailable';
  const generating = status === 'generating' || request.isPending;
  // What is shown as the narrative: the ready one, or — while a new one is being written — the
  // previous one the server still sends along (marked "being renewed").
  const renewing =
    data !== undefined &&
    status === 'generating' &&
    (data.summary.length > 0 || data.recommendations.length > 0);
  const ready = data !== undefined && (status === 'ready' || renewing) ? data : null;
  const requestFailure =
    request.error === null || request.error === undefined
      ? null
      : describeControlFailure(request.error);
  const confirmId = 'report-narrative-confirm';

  return (
    <section
      aria-labelledby="report-narrative-title"
      className="min-w-0 rounded-md border border-ai-line bg-ai-soft"
      data-testid="report-narrative"
      data-status={status ?? (narrative.isError ? 'unread' : 'loading')}
    >
      <header className="flex min-h-10 flex-wrap items-center gap-x-3 gap-y-1 border-b border-ai-line px-4 py-1.5">
        <Sparkles className="size-4 shrink-0 text-ai" aria-hidden="true" />
        <h2 id="report-narrative-title" className="min-w-0 flex-1 text-sm font-semibold text-fg">
          {t('report.narrative.title')}
        </h2>
        <Badge tone="ai">{t('report.narrative.badge')}</Badge>
      </header>
      <div className="flex flex-col gap-3 p-4">
        {data === undefined ? (
          narrative.isError ? (
            <div className="flex flex-col gap-2" role="alert" data-testid="report-narrative-unread">
              <p className="text-sm text-fg-body">
                {t('report.narrative.readError')} {readFailureText(narrative.error).summary}
              </p>
              <span>
                <Button size="sm" onClick={narrative.refetch}>
                  {t('common.retry')}
                </Button>
              </span>
            </div>
          ) : (
            <Skeleton className="h-3 w-56" aria-label={t('common.loading')} />
          )
        ) : (
          <>
            {status !== 'ready' && status !== null ? (
              <div
                className="flex flex-col gap-1"
                role={status === 'failed' ? 'alert' : 'status'}
                data-testid="report-narrative-state"
              >
                <p className="flex items-center gap-2 text-sm font-medium text-fg">
                  {status === 'generating' ? <Spinner /> : null}
                  {t(`report.narrative.${status}.title`)}
                </p>
                <p className="text-sm text-pretty text-fg-body">
                  {t(`report.narrative.${status}.body`)}
                </p>
                {renewing ? (
                  <p className="text-xs text-fg-secondary" data-testid="report-narrative-renewing">
                    {t('report.narrative.renewing')}
                  </p>
                ) : null}
                {data.error ? (
                  <p
                    className="text-xs break-words text-fg-secondary"
                    data-testid="report-narrative-reason"
                  >
                    {data.error}
                  </p>
                ) : null}
              </div>
            ) : null}

            {ready !== null ? (
              <>
                {status === 'ready' && ready.error ? (
                  // The last attempt to write it again failed: what follows is the earlier one.
                  <div
                    role="alert"
                    className="flex flex-col gap-1"
                    data-testid="report-narrative-regenerate-failed"
                  >
                    <p className="text-sm font-medium text-fg">
                      {t('report.narrative.regenerateFailed')}
                    </p>
                    <p
                      className="text-xs break-words text-fg-secondary"
                      data-testid="report-narrative-reason"
                    >
                      {ready.error}
                    </p>
                  </div>
                ) : null}
                {ready.stale ? (
                  <p
                    role="alert"
                    className="text-sm text-fg-body"
                    data-testid="report-narrative-stale"
                  >
                    {t('report.narrative.stale')}
                  </p>
                ) : null}
                <Statements
                  title={t('report.narrative.summary')}
                  statements={ready.summary}
                  testId="report-narrative-summary"
                />
                <Statements
                  title={t('report.narrative.recommendations')}
                  statements={ready.recommendations}
                  testId="report-narrative-recommendations"
                />
                {ready.summary.length === 0 && ready.recommendations.length === 0 ? (
                  <p
                    role="alert"
                    className="text-sm text-fg-body"
                    data-testid="report-narrative-empty"
                  >
                    {t('report.narrative.empty')}
                  </p>
                ) : null}
                {ready.droppedStatements > 0 ? (
                  <p className="text-xs text-fg-secondary" data-testid="report-narrative-dropped">
                    {t('report.narrative.droppedStatements', { count: ready.droppedStatements })}
                  </p>
                ) : null}
                <p className="text-xs text-fg-muted">
                  {[
                    ready.providerKind,
                    ready.model,
                    ready.generatedAt === null ? null : formatDateTime(ready.generatedAt),
                  ]
                    .filter((part) => part !== null)
                    .join(' · ')}
                </p>
              </>
            ) : null}

            {status === 'generating' ? null : (
              <div className="flex flex-col gap-2">
                <span>
                  <Button
                    ref={trigger}
                    size="sm"
                    disabled={generating || !online}
                    aria-expanded={confirming}
                    aria-controls={confirmId}
                    aria-describedby={unavailable ? 'report-narrative-retry-note' : undefined}
                    onClick={() => setConfirming(true)}
                    data-testid="report-narrative-generate"
                  >
                    {t(
                      status === 'none' || unavailable
                        ? 'report.narrative.generate'
                        : 'report.narrative.regenerate',
                    )}
                  </Button>
                </span>
                {unavailable ? (
                  <p
                    id="report-narrative-retry-note"
                    className="text-xs text-fg-secondary"
                    data-testid="report-narrative-retry-note"
                  >
                    {t('report.narrative.retryUnavailable')}
                  </p>
                ) : null}
                {confirming ? (
                  <div
                    id={confirmId}
                    role="group"
                    aria-label={t('report.narrative.confirmLabel')}
                    className="flex flex-col gap-2 rounded-sm border border-ai-line bg-panel p-3"
                    data-testid={confirmId}
                  >
                    <p className="text-sm font-medium text-fg">
                      {t('report.narrative.confirmTitle')}
                    </p>
                    <p className="text-sm text-pretty text-fg-body">
                      {t('report.narrative.confirmBody')}
                    </p>
                    <div className="flex flex-wrap gap-2">
                      <Button
                        size="sm"
                        variant="primary"
                        autoFocus
                        onClick={() => {
                          closeConfirm();
                          request.generate();
                        }}
                        data-testid="report-narrative-confirm-accept"
                      >
                        {t('report.narrative.confirmAccept')}
                      </Button>
                      <Button
                        size="sm"
                        onClick={closeConfirm}
                        data-testid="report-narrative-confirm-cancel"
                      >
                        {t('common.cancel')}
                      </Button>
                    </div>
                  </div>
                ) : null}
                {requestFailure !== null && !request.isPending ? (
                  <p
                    role="alert"
                    className="text-sm text-fg-body"
                    data-testid="report-narrative-error"
                  >
                    {requestFailure.refused
                      ? requestFailure.message
                      : [t('report.narrative.requestError'), requestFailure.detail]
                          .filter((part) => part !== null)
                          .join(' ')}
                  </p>
                ) : null}
              </div>
            )}
          </>
        )}

        <p className="text-xs text-pretty text-fg-secondary" data-testid="report-narrative-note">
          {t('report.narrative.independent')}
        </p>
      </div>
    </section>
  );
}
