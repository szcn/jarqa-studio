import type {
  KnowledgeActivity,
  KnowledgeCitedDocument,
  KnowledgeExploreRequest,
  KnowledgeFact,
  KnowledgeGatewayDocument,
  KnowledgeGatewayStatus,
  KnowledgeLogicalArea,
  KnowledgePermittedBank,
  KnowledgeRecallResponse,
  KnowledgeReflectResponse,
  KnowledgeSource,
} from '@studio/contracts';
import { Compass, PowerOff } from 'lucide-react';
import { useEffect, useId, useState, type FormEvent, type ReactNode } from 'react';
import { InlineConfirm, Notice } from '../agents/parts';
import { knowledgeSlowness, type KnowledgeGatewayDocumentRef } from '../api/knowledgeGateway';
import { readFailureText } from '../api/readFailure';
import {
  Badge,
  Button,
  EmptyState,
  Panel,
  Select,
  Skeleton,
  Spinner,
  StatusIndicator,
  Textarea,
} from '../ds';
import { t } from '../i18n';
import { JiraText } from '../jira/JiraText';
import { cx } from '../lib/cx';
import { formatDateTime, formatDuration, formatNumber } from '../lib/format';
import {
  STAGE_STATUS,
  stageCodeLabel,
  stageCountsText,
  stageLabel,
  stageStatusLabel,
} from '../workspace/panels/knowledge/labels';
import { RecordStatusBadge, RoleBadge } from '../workspace/panels/knowledge/roles';
import { DocumentPreview } from './DocumentTable';
import {
  AREAS,
  DOC_KIND,
  filterReasonText,
  LLM_PROFILE,
  PRIVACY_MODE,
  QUERY_STATUS,
  radioLabel,
  REFLECT_STATUS,
  SOURCE_KIND,
  VERIFICATION,
} from './labels';

const QUESTION_MIN = 2;
const QUESTION_MAX = 1000;

/** A failed call in words, the shared way (B71-08). */
function FailureText({ title, error, testId }: { title: string; error: unknown; testId: string }) {
  const failure = readFailureText(error);
  return (
    <p className="text-sm whitespace-pre-line text-failure" role="alert" data-testid={testId}>
      {title}
      {'\n'}
      {failure.summary}
      {failure.detail ? `\n${failure.detail}` : ''}
    </p>
  );
}

/** Several values chosen as chips; none chosen means "every permitted one". */
function ChipChecks<V extends string>({
  legend,
  options,
  value,
  onChange,
  testId,
  disabled,
  empty,
}: {
  legend: string;
  options: readonly { value: V; label: ReactNode; mono?: boolean }[];
  value: readonly V[];
  onChange(next: V[]): void;
  testId: string;
  disabled?: boolean;
  empty?: string;
}) {
  return (
    <fieldset className="flex min-w-0 flex-col gap-1.5" disabled={disabled} data-testid={testId}>
      <legend className="mb-1 text-xs font-medium text-fg-secondary">{legend}</legend>
      {options.length === 0 ? (
        <p className="text-xs text-fg-muted">{empty}</p>
      ) : (
        <div className="flex flex-wrap gap-1.5">
          {options.map((option) => (
            <label
              key={option.value}
              className={`${radioLabel} ${option.mono ? 'font-mono text-xs' : ''}`}
            >
              <input
                type="checkbox"
                value={option.value}
                checked={value.includes(option.value)}
                onChange={(event) =>
                  onChange(
                    event.target.checked
                      ? [...value, option.value]
                      : value.filter((item) => item !== option.value),
                  )
                }
                className="size-3.5 shrink-0 accent-brand"
                data-testid={`${testId}-${option.value}`}
              />
              {option.label}
            </label>
          ))}
        </div>
      )}
    </fieldset>
  );
}

function Field({
  label,
  children,
  testId,
  wide = false,
}: {
  label: string;
  children: ReactNode;
  testId?: string;
  /** Takes two of the three columns (a document id is far longer than a version). */
  wide?: boolean;
}) {
  return (
    <div className={cx('flex min-w-0 flex-col gap-0.5', wide && '@2xl:col-span-2')}>
      <dt className="text-xs text-fg-muted">{label}</dt>
      {/* Breaks where the text allows first (a hyphen), inside a word only when it must. */}
      <dd className="min-w-0 text-xs wrap-anywhere text-fg-secondary" data-testid={testId}>
        {children}
      </dd>
    </div>
  );
}

/**
 * The real stages of one Bilgi screen query (K-241: broadcast under its `queryId`, never stored),
 * the latest word on each. Nothing is invented: a stage the server did not publish is not shown.
 */
export function QueryStages({
  stages,
  testId,
}: {
  stages: readonly KnowledgeActivity[];
  testId: string;
}) {
  if (stages.length === 0) return null;
  return (
    <ol
      className="flex flex-col gap-1"
      aria-label={t('knowledge.explorer.stages')}
      aria-live="polite"
      data-testid={testId}
    >
      {stages.map((activity) => (
        <li
          key={activity.stage}
          className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-0.5 text-xs"
          data-testid={`${testId}-item`}
          data-stage={activity.stage}
          data-status={activity.status}
          data-code={activity.code ?? undefined}
        >
          <span className="min-w-0 text-fg-body">{stageLabel(activity.stage)}</span>
          <StatusIndicator
            tone={STAGE_STATUS[activity.status].tone}
            label={stageStatusLabel(activity)}
            pulse={activity.status === 'started'}
          />
          {activity.code === null ? null : (
            <span className="text-fg-muted">{stageCodeLabel(activity.code)}</span>
          )}
          {activity.counts === null ? null : (
            <span className="text-fg-muted">{stageCountsText(activity.counts)}</span>
          )}
        </li>
      ))}
    </ol>
  );
}

/**
 * An ask on its way: the time passed against the server's limit, the query's real stages as they
 * arrive (K-241; none until the server publishes one, and the time passed is the fallback), and
 * Cancel. The seconds tick quietly; the region itself says once what is going on.
 */
export function AskProgress({
  startedAt,
  limitMs,
  label,
  onCancel,
  stages = [],
  testId,
}: {
  startedAt: number;
  /** The server's limit for this ask; unknown when the status could not be read. */
  limitMs?: number | undefined;
  label: string;
  onCancel?: (() => void) | undefined;
  /** The ask's real stages so far (only a recall has them). */
  stages?: readonly KnowledgeActivity[] | undefined;
  testId: string;
}) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  const elapsedMs = Math.max(0, now - startedAt);
  const seconds = Math.floor(elapsedMs / 1000);
  const limit = limitMs === undefined ? null : Math.round(limitMs / 1000);
  const over = limitMs !== undefined && elapsedMs >= limitMs;
  return (
    <div
      className="flex flex-col gap-2"
      role="status"
      aria-label={label}
      data-testid={testId}
      data-elapsed={seconds}
    >
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
        <span className="inline-flex items-center gap-2 text-sm text-fg">
          <Spinner className="text-fg-muted" />
          {label}
        </span>
        <span
          className="font-mono text-xs text-fg-secondary"
          aria-live="off"
          data-testid={`${testId}-elapsed`}
        >
          {limit === null
            ? t('knowledge.explorer.elapsed', { seconds: formatNumber(seconds) })
            : t('knowledge.explorer.elapsedOf', {
                seconds: formatNumber(Math.min(seconds, limit)),
                limit: formatNumber(limit),
              })}
        </span>
        {limitMs === undefined ? null : (
          <progress
            className="h-1.5 w-32 accent-(--status-running)"
            value={Math.min(elapsedMs, limitMs)}
            max={limitMs}
            aria-label={t('knowledge.explorer.elapsedBar')}
          />
        )}
        {onCancel ? (
          <Button size="sm" onClick={onCancel} data-testid={`${testId}-cancel`}>
            {t('knowledge.explorer.cancel')}
          </Button>
        ) : null}
      </div>
      <QueryStages stages={stages} testId={`${testId}-stages`} />
      <p className="text-xs text-pretty text-fg-muted" aria-live="off">
        {over
          ? t('knowledge.explorer.overLimit')
          : limit === null
            ? t('knowledge.explorer.slowNoteUnknown')
            : t('knowledge.explorer.slowNote', { limit: formatNumber(limit) })}
      </p>
    </div>
  );
}

/**
 * "Bilgi şu an yavaş ya da erişilemez": the answer did not come in time, or Hindsight could not
 * be asked. Studio goes on; the user may try again. A search that ran out of time (`search`) says
 * so in its own words and never that the service could not be reached: the service was up.
 */
export function SlowNotice({
  kind,
  search = false,
  onRetry,
  testId,
  disabled,
}: {
  kind: 'slow' | 'unreachable';
  /** The slow answer was a search (recall), not a synthesis. */
  search?: boolean;
  onRetry?: (() => void) | undefined;
  testId: string;
  disabled?: boolean | undefined;
}) {
  const searchSlow = search && kind === 'slow';
  return (
    <div
      role="alert"
      className="flex flex-col gap-2 rounded-sm border border-line bg-warning-soft px-3 py-2.5"
      data-testid={testId}
      data-kind={kind}
    >
      <p className="text-sm font-medium text-fg">
        {t(searchSlow ? 'knowledge.explorer.searchSlowTitle' : 'knowledge.explorer.slowTitle')}
      </p>
      <p className="text-xs text-pretty text-fg-secondary">
        {t(
          searchSlow
            ? 'knowledge.explorer.searchSlowBody'
            : kind === 'slow'
              ? 'knowledge.explorer.slowBody'
              : 'knowledge.explorer.unreachableBody',
        )}
      </p>
      {onRetry ? (
        <div>
          <Button size="sm" onClick={onRetry} disabled={disabled} data-testid={`${testId}-retry`}>
            {t('common.retry')}
          </Button>
        </div>
      ) : null}
    </div>
  );
}

const none = () => <span className="text-fg-muted">{t('knowledge.explorer.none')}</span>;

function VerificationBadge({ value }: { value: KnowledgeFact['verification'] }) {
  const info = VERIFICATION[value];
  return (
    <span className="inline-flex" data-verification={value}>
      <Badge tone={info.tone}>{t(info.labelKey)}</Badge>
    </span>
  );
}

/** One fact as plain text (it came from a company document): never a link or markup. */
function FactLine({ fact }: { fact: KnowledgeFact }) {
  return (
    <li
      className="flex flex-col gap-1 rounded-sm border border-line-subtle bg-sunken px-3 py-2"
      data-testid="knowledge-explorer-fact"
      data-fact-id={fact.id}
      data-verification={fact.verification}
    >
      <span className="flex flex-wrap items-center gap-1.5">
        <VerificationBadge value={fact.verification} />
        {fact.refs.map((label) => (
          <span key={label} className="font-mono text-2xs text-fg-muted">
            [{label}]
          </span>
        ))}
      </span>
      <JiraText
        text={fact.text}
        className="text-sm text-fg-body"
        testId="knowledge-explorer-fact-text"
      />
    </li>
  );
}

/** A cited document: where it is (as text), its version, section and recency, its facts. */
function CitedDocument({
  document,
  attached,
  facts,
  onOpen,
  disabled,
}: {
  document: KnowledgeCitedDocument;
  /**
   * The document's bank is an attached one (Studio did not write it, e.g. loaded from a backup):
   * Studio's state table never has its documents, so "not in the table" is not worth a warning.
   */
  attached: boolean;
  facts: KnowledgeFact[];
  onOpen?(ref: KnowledgeGatewayDocumentRef): void;
  disabled?: boolean;
}) {
  return (
    <li
      className="flex flex-col gap-3 border-b border-line-subtle px-4 py-3 last:border-b-0"
      data-testid="knowledge-explorer-document"
      data-label={document.label}
      data-document-id={document.documentId}
      data-bank={document.bank}
      data-verification={document.verification}
    >
      <div className="flex flex-wrap items-start gap-x-3 gap-y-1.5">
        <span className="font-mono text-xs text-fg-secondary">[{document.label}]</span>
        <span className="flex min-w-0 flex-1 basis-64 flex-col gap-1">
          {/* A title comes from Jira, Confluence or a file: plain text. */}
          <JiraText
            as="span"
            text={document.title ?? t('knowledge.explorer.untitled')}
            className="text-sm font-medium text-fg"
            testId="knowledge-explorer-document-title"
          />
          <span className="flex flex-wrap items-center gap-1.5">
            {document.sourceType ? (
              <Badge>{t(SOURCE_KIND[document.sourceType].labelKey)}</Badge>
            ) : null}
            <Badge>{t(DOC_KIND[document.docKind].labelKey)}</Badge>
            <RoleBadge role={document.role} />
            <RecordStatusBadge status={document.recordStatus} />
            <VerificationBadge value={document.verification} />
            {document.codeDerived ? (
              <Badge tone="warning">{t('knowledge.explorer.codeDerived')}</Badge>
            ) : null}
            {document.known || attached ? null : (
              <span className="inline-flex" data-testid="knowledge-explorer-document-unknown">
                <Badge tone="warning">{t('knowledge.explorer.unknownDocument')}</Badge>
              </span>
            )}
          </span>
        </span>
        {onOpen ? (
          <Button
            size="sm"
            disabled={disabled}
            onClick={() => onOpen({ bank: document.bank, documentId: document.documentId })}
            aria-label={t('knowledge.explorer.openOf', { id: document.documentId })}
            data-testid="knowledge-explorer-open"
          >
            {t('knowledge.explorer.open')}
          </Button>
        ) : null}
      </div>
      <dl className="grid grid-cols-1 gap-x-6 gap-y-2 @2xl:grid-cols-3">
        <Field
          label={t('knowledge.explorer.documentId')}
          testId="knowledge-explorer-document-id"
          wide
        >
          <span className="font-mono">{document.documentId}</span>
          <span className="block font-mono text-fg-muted">{document.bank}</span>
        </Field>
        {/* The address is text to read and copy, not a link (same rule as Jira text). */}
        {document.sourceUrl ? (
          <Field label={t('knowledge.explorer.sourceUrl')} testId="knowledge-explorer-source-url">
            <span className="font-mono">{document.sourceUrl}</span>
          </Field>
        ) : null}
        <Field label={t('knowledge.explorer.version')} testId="knowledge-explorer-version">
          {document.version ? <span className="font-mono">{document.version}</span> : none()}
        </Field>
        {document.section ? (
          <Field label={t('knowledge.explorer.section')} testId="knowledge-explorer-section">
            <JiraText as="span" text={document.section} />
          </Field>
        ) : null}
        <Field label={t('knowledge.explorer.updatedAt')} testId="knowledge-explorer-updated">
          {document.updatedAt ? (
            <time dateTime={document.updatedAt}>{formatDateTime(document.updatedAt)}</time>
          ) : (
            none()
          )}
        </Field>
      </dl>
      <div className="flex flex-col gap-1.5">
        <span className="text-xs text-fg-muted">{t('knowledge.explorer.excerpts')}</span>
        {facts.length === 0 ? (
          <p className="text-xs text-fg-secondary">{t('knowledge.explorer.noExcerpt')}</p>
        ) : (
          <ul className="flex flex-col gap-1.5">
            {facts.map((fact) => (
              <FactLine key={fact.id} fact={fact} />
            ))}
          </ul>
        )}
      </div>
    </li>
  );
}

/** Facts grouped under the documents they cite; the rest (no cited document) apart. */
export function groupFacts(recall: Pick<KnowledgeRecallResponse, 'facts' | 'documents'>): {
  byLabel: Map<string, KnowledgeFact[]>;
  unsupported: KnowledgeFact[];
} {
  const labels = new Set(recall.documents.map((document) => document.label));
  const byLabel = new Map<string, KnowledgeFact[]>();
  const unsupported: KnowledgeFact[] = [];
  for (const fact of recall.facts) {
    const cited = fact.refs.filter((label) => labels.has(label));
    if (cited.length === 0) unsupported.push(fact);
    for (const label of cited) byLabel.set(label, [...(byLabel.get(label) ?? []), fact]);
  }
  return { byLabel, unsupported };
}

/** The bank a synthesis is offered in first: the one that answered with the most hits. */
export function defaultReflectBank(recall: KnowledgeRecallResponse): string | null {
  const answered = recall.banks
    .filter((bank) => bank.status === 'ok' || bank.status === 'cached')
    .sort((a, b) => b.hits - a.hits);
  return answered[0]?.bank ?? recall.applied.banks[0] ?? null;
}

/**
 * Why a recall with no answer has none. `slow`: a bank was asked and ran out of time, or the
 * time ran out before the banks' turn came (the service was up). `unreachable`: no bank could be
 * asked at all, or a bank failed outright and none timed out.
 */
export function recallDown(
  recall: Pick<KnowledgeRecallResponse, 'status' | 'banks'>,
): 'slow' | 'unreachable' | null {
  if (recall.status !== 'unavailable') return null;
  if (recall.banks.some((bank) => bank.status === 'timeout')) return 'slow';
  if (recall.banks.length === 0 || recall.banks.some((bank) => bank.status === 'failed'))
    return 'unreachable';
  return 'slow';
}

/** K-423: how many of the banks asked have answered ("7 / 10 banka yanıt verdi"). */
export function answeredBanks(recall: Pick<KnowledgeRecallResponse, 'banks' | 'applied'>): {
  answered: number;
  asked: number;
} {
  return {
    answered: recall.banks.filter((bank) => bank.status === 'ok' || bank.status === 'cached')
      .length,
    asked: recall.applied.banks.length,
  };
}

function RecallResult({
  recall,
  soFar = false,
  attachedBanks,
  onOpenDocument,
  onRetry,
  disabled,
}: {
  recall: KnowledgeRecallResponse;
  /** The search goes on: this is what the banks that answered brought (K-423). */
  soFar?: boolean;
  /** The banks Studio did not write itself (origin `attached`). */
  attachedBanks: ReadonlySet<string>;
  onOpenDocument?(ref: KnowledgeGatewayDocumentRef): void;
  onRetry?: (() => void) | undefined;
  disabled?: boolean;
}) {
  const status = QUERY_STATUS[recall.status];
  const { byLabel, unsupported } = groupFacts(recall);
  const failedBanks = recall.banks.filter(
    (bank) => bank.status === 'failed' || bank.status === 'timeout',
  );
  // Its turn did not come within the time limit (a cancelled question has its own words).
  const unasked = recall.banks.filter((bank) => bank.status === 'skipped' && bank.code === null);
  const { answered, asked } = answeredBanks(recall);
  const filtered = Object.entries(recall.filtered).filter(([, count]) => (count ?? 0) > 0);
  const found = recall.status === 'ok' || recall.status === 'partial';
  const down = recallDown(recall);
  return (
    <>
      {down === null ? null : (
        <SlowNotice
          kind={down}
          search
          onRetry={onRetry}
          disabled={disabled}
          testId="knowledge-explorer-slow"
        />
      )}
      <Panel
        title={t(soFar ? 'knowledge.explorer.soFarTitle' : 'knowledge.explorer.resultTitle')}
        data-testid={soFar ? 'knowledge-explorer-so-far' : 'knowledge-explorer-result'}
        data-status={recall.status}
        data-query-id={recall.queryId}
      >
        <div className="flex flex-col gap-3">
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5">
            <StatusIndicator
              tone={soFar ? 'running' : status.tone}
              label={
                soFar
                  ? t('knowledge.explorer.answeredSoFar', {
                      answered: formatNumber(answered),
                      asked: formatNumber(asked),
                    })
                  : t(down === 'slow' ? 'knowledge.explorer.timedOutStatus' : status.labelKey)
              }
              data-testid="knowledge-explorer-status"
            />
            {!soFar && recall.status === 'partial' ? (
              <span className="text-sm text-fg" data-testid="knowledge-explorer-answered">
                {t('knowledge.explorer.answered', {
                  answered: formatNumber(answered),
                  asked: formatNumber(asked),
                })}
              </span>
            ) : null}
            {found ? (
              <span className="text-sm text-fg" data-testid="knowledge-explorer-summary">
                {t('knowledge.explorer.resultSummary', {
                  documents: formatNumber(recall.documents.length),
                  facts: formatNumber(recall.facts.length),
                })}
              </span>
            ) : null}
            {recall.cached ? <Badge>{t('knowledge.explorer.cached')}</Badge> : null}
            {soFar ? null : (
              <span className="text-xs text-fg-muted">
                {t('knowledge.explorer.duration', { duration: formatDuration(recall.durationMs) })}
              </span>
            )}
          </div>
          <div className="flex flex-col gap-0.5 text-xs text-fg-secondary">
            <span data-testid="knowledge-explorer-applied-banks">
              {recall.applied.banks.length === 0
                ? t('knowledge.explorer.appliedNone')
                : t('knowledge.explorer.appliedBanks', { banks: recall.applied.banks.join(', ') })}
            </span>
            <span
              data-testid="knowledge-explorer-applied-mode"
              data-value={recall.applied.privacyMode}
            >
              {t('knowledge.explorer.appliedMode', {
                mode: t(PRIVACY_MODE[recall.applied.privacyMode].labelKey),
              })}
            </span>
            {failedBanks.length > 0 ? (
              <span className="text-warning" data-testid="knowledge-explorer-failed-banks">
                {t('knowledge.explorer.failedBanks', {
                  banks: failedBanks.map((bank) => bank.bank).join(', '),
                })}
              </span>
            ) : null}
            {unasked.length > 0 ? (
              <span className="text-warning" data-testid="knowledge-explorer-unasked-banks">
                {t('knowledge.explorer.unaskedBanks', {
                  banks: unasked.map((bank) => bank.bank).join(', '),
                })}
              </span>
            ) : null}
            {recall.budgetLeft !== null ? (
              <span>
                {t('knowledge.explorer.budgetLeft', { count: formatNumber(recall.budgetLeft) })}
              </span>
            ) : null}
          </div>
          {/* K-423: the banks that answered come from the cache; only the others are asked again. */}
          {!soFar && recall.status === 'partial' && answered < asked && onRetry ? (
            <div>
              <Button
                size="sm"
                onClick={onRetry}
                disabled={disabled}
                data-testid="knowledge-explorer-ask-rest"
              >
                {t('knowledge.explorer.askRest')}
              </Button>
            </div>
          ) : null}
          {filtered.length > 0 ? (
            <div className="flex flex-col gap-1" data-testid="knowledge-explorer-filtered">
              <span className="text-xs text-fg-muted">{t('knowledge.explorer.filteredTitle')}</span>
              <ul className="flex flex-wrap gap-1.5">
                {filtered.map(([reason, count]) => (
                  <li key={reason} data-reason={reason} data-count={count}>
                    <Badge>
                      {t('knowledge.explorer.filteredItem', {
                        reason: filterReasonText(reason),
                        count: formatNumber(count ?? 0),
                      })}
                    </Badge>
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
        </div>
      </Panel>

      {recall.documents.length > 0 ? (
        <Panel
          flush
          title={t('knowledge.explorer.documentsLabel')}
          data-testid="knowledge-explorer-documents"
          data-count={recall.documents.length}
        >
          <ul aria-label={t('knowledge.explorer.documentsLabel')}>
            {recall.documents.map((document) => (
              <CitedDocument
                key={document.label}
                document={document}
                attached={attachedBanks.has(document.bank)}
                facts={byLabel.get(document.label) ?? []}
                onOpen={onOpenDocument}
                disabled={disabled}
              />
            ))}
          </ul>
        </Panel>
      ) : null}

      {unsupported.length > 0 ? (
        <Panel
          title={t('knowledge.explorer.unsupportedTitle')}
          data-testid="knowledge-explorer-unsupported"
          data-count={unsupported.length}
        >
          <div className="flex flex-col gap-2">
            <p className="text-xs text-pretty text-warning">
              {t('knowledge.explorer.unsupportedNote')}
            </p>
            <ul className="flex flex-col gap-1.5">
              {unsupported.map((fact) => (
                <FactLine key={fact.id} fact={fact} />
              ))}
            </ul>
          </div>
        </Panel>
      ) : null}
    </>
  );
}

function Synthesis({
  banks,
  initialBank,
  onReflect,
  reflecting,
  reflectStartedAt,
  reflectLimitMs,
  onCancelReflect,
  reflectCancelled,
  reflection,
  error,
  onOpenDocument,
  disabled,
  codeExternal = false,
}: {
  banks: readonly string[];
  initialBank: string;
  /** K-317: a `-local` bank reflects on the subscription profile too. */
  codeExternal?: boolean;
  onReflect(bank: string): void;
  reflecting?: boolean;
  reflectStartedAt?: number | null | undefined;
  reflectLimitMs?: number | undefined;
  onCancelReflect?: (() => void) | undefined;
  reflectCancelled?: boolean | undefined;
  reflection: KnowledgeReflectResponse | null;
  error?: unknown;
  onOpenDocument?(ref: KnowledgeGatewayDocumentRef): void;
  disabled?: boolean;
}) {
  const label = useId();
  const [bank, setBank] = useState(initialBank);
  const [confirming, setConfirming] = useState(false);
  const [lastBank, setLastBank] = useState<string | null>(null);
  const chosen = banks.includes(bank) ? bank : initialBank;
  const status = reflection ? REFLECT_STATUS[reflection.status] : null;
  const errorSlowness = error ? knowledgeSlowness(error) : null;
  const answerSlowness =
    reflection?.status === 'llm_busy'
      ? ('slow' as const)
      : reflection?.status === 'unavailable'
        ? ('unreachable' as const)
        : null;
  const retry =
    lastBank === null
      ? undefined
      : () => {
          onReflect(lastBank);
        };
  return (
    <Panel
      title={t('knowledge.explorer.synthTitle')}
      data-testid="knowledge-explorer-synthesis"
      data-state={reflecting ? 'loading' : (reflection?.status ?? (error ? 'error' : 'idle'))}
      aria-busy={reflecting ? 'true' : undefined}
    >
      <div className="flex flex-col gap-3">
        <p className="text-xs text-pretty text-fg-muted">{t('knowledge.explorer.synthIntro')}</p>
        <div className="flex flex-wrap items-center gap-2">
          <span id={label} className="text-sm text-fg-secondary">
            {t('knowledge.explorer.synthBank')}
          </span>
          <Select
            value={chosen}
            onValueChange={setBank}
            options={banks.map((value) => ({ value, label: value }))}
            aria-labelledby={label}
            disabled={disabled || reflecting}
            data-testid="knowledge-explorer-synth-bank"
          />
          <Button
            disabled={disabled || confirming}
            loading={reflecting}
            onClick={() => setConfirming(true)}
            data-testid="knowledge-explorer-synth"
          >
            {t('knowledge.explorer.synthAsk')}
          </Button>
        </div>
        {confirming ? (
          <InlineConfirm
            title={t('knowledge.explorer.synthConfirmTitle')}
            body={t(
              codeExternal
                ? 'knowledge.explorer.synthConfirmBodyCodeExternal'
                : 'knowledge.explorer.synthConfirmBody',
              { bank: chosen },
            )}
            confirmLabel={t('knowledge.explorer.synthConfirm')}
            onConfirm={() => {
              setConfirming(false);
              setLastBank(chosen);
              onReflect(chosen);
            }}
            onCancel={() => setConfirming(false)}
            testId="knowledge-explorer-synth-confirm"
          />
        ) : null}
        {reflecting ? (
          reflectStartedAt === null || reflectStartedAt === undefined ? (
            <div role="status" aria-label={t('knowledge.explorer.synthLoading')}>
              <Skeleton className="h-3 w-80 max-w-full" />
            </div>
          ) : (
            <AskProgress
              startedAt={reflectStartedAt}
              limitMs={reflectLimitMs}
              label={t('knowledge.explorer.synthLoading')}
              onCancel={onCancelReflect}
              testId="knowledge-explorer-synth-loading"
            />
          )
        ) : reflectCancelled ? (
          <p className="text-xs text-fg-secondary" data-testid="knowledge-explorer-synth-cancelled">
            {t('knowledge.explorer.synthCancelled')}
          </p>
        ) : errorSlowness !== null ? (
          <SlowNotice
            kind={errorSlowness}
            onRetry={retry}
            disabled={disabled}
            testId="knowledge-explorer-synth-slow"
          />
        ) : error ? (
          <FailureText
            title={t('knowledge.explorer.synthError')}
            error={error}
            testId="knowledge-explorer-synth-error"
          />
        ) : reflection && status ? (
          <div className="flex flex-col gap-2" data-testid="knowledge-explorer-synth-result">
            {answerSlowness === null ? null : (
              <SlowNotice
                kind={answerSlowness}
                onRetry={retry}
                disabled={disabled}
                testId="knowledge-explorer-synth-slow"
              />
            )}
            <span className="flex flex-wrap items-center gap-x-4 gap-y-1">
              <StatusIndicator tone={status.tone} label={t(status.labelKey)} />
              <VerificationBadge value={reflection.verification} />
              <span className="text-xs text-fg-muted">
                {t('knowledge.explorer.synthProfile', {
                  profile: t(LLM_PROFILE[reflection.profile].labelKey),
                })}
              </span>
            </span>
            {reflection.text ? (
              <>
                <p className="text-xs text-warning">{t('knowledge.explorer.synthNote')}</p>
                <JiraText
                  text={reflection.text}
                  className="max-h-96 overflow-auto rounded-sm border border-line bg-sunken px-3 py-2 text-sm text-fg-body"
                  testId="knowledge-explorer-synth-text"
                />
              </>
            ) : null}
            {reflection.documents.length > 0 ? (
              <ul className="flex flex-col gap-1" data-testid="knowledge-explorer-synth-documents">
                {reflection.documents.map((document) => (
                  <li
                    key={document.label}
                    className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs"
                    data-document-id={document.documentId}
                  >
                    <span className="font-mono text-fg-secondary">[{document.label}]</span>
                    <JiraText
                      as="span"
                      text={document.title ?? t('knowledge.explorer.untitled')}
                      className="text-fg"
                    />
                    <span className="font-mono wrap-anywhere text-fg-muted">
                      {document.documentId}
                    </span>
                    {onOpenDocument ? (
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={disabled}
                        onClick={() =>
                          onOpenDocument({ bank: document.bank, documentId: document.documentId })
                        }
                        aria-label={t('knowledge.explorer.openOf', { id: document.documentId })}
                      >
                        {t('knowledge.explorer.open')}
                      </Button>
                    ) : null}
                  </li>
                ))}
              </ul>
            ) : null}
          </div>
        ) : null}
      </div>
    </Panel>
  );
}

export interface KnowledgeExplorerProps {
  /** The gateway's status; undefined while it is read or when it could not be read. */
  status: KnowledgeGatewayStatus | undefined;
  /** The status read failed (search is still offered: the server decides). */
  statusFailed?: boolean;
  /** Company Knowledge is off (the default setting or a `knowledge_disabled` refusal). */
  knowledgeOff?: boolean;
  sources: readonly KnowledgeSource[];
  /** The permitted banks; undefined while read; null when they could not be read. */
  banks: readonly KnowledgePermittedBank[] | null | undefined;
  onSearch(request: KnowledgeExploreRequest): void;
  searching?: boolean;
  /** When the search on its way started (the time passed is shown against the limit). */
  searchStartedAt?: number | null;
  /** The real stages of the last search (K-241), shown while it runs and after a cancel. */
  searchStages?: readonly KnowledgeActivity[];
  /** Stops the search on its way; nothing it brings is shown. */
  onCancelSearch?(): void;
  /** The last search was cancelled by the user. */
  searchCancelled?: boolean;
  /** Asks the last question again (after a timeout or an unreachable Hindsight). */
  onRetrySearch?(): void;
  /** The server's recall limit (`status.limits.recallTimeoutMs`). */
  recallLimitMs?: number;
  result: KnowledgeRecallResponse | null;
  searchError?: unknown;
  onReflect(bank: string): void;
  reflecting?: boolean;
  reflectStartedAt?: number | null;
  onCancelReflect?(): void;
  reflectCancelled?: boolean;
  /** The server's synthesis limit (`status.limits.reflectTimeoutMs`). */
  reflectLimitMs?: number;
  reflection: KnowledgeReflectResponse | null;
  reflectError?: unknown;
  /** "Belgeyi aç": the text is read on this click only. */
  onOpenDocument(ref: KnowledgeGatewayDocumentRef): void;
  openDocument: KnowledgeGatewayDocumentRef | null;
  document: KnowledgeGatewayDocument | null;
  documentError?: unknown;
  onCloseDocument(): void;
  /** Goes to the settings section (where Company Knowledge is turned on). */
  onOpenSettings?(): void;
  /** Offline: nothing can be asked. */
  disabled?: boolean;
}

/**
 * FAZ 7.4 §4: the Knowledge Explorer. A natural-language question goes through the gateway
 * (`/explore`, recall only); the answer is drawn as the documents it rests on (title, id, source
 * address as text, version, section, recency) with the facts under each, every fact marked by
 * its basis. Facts no cited document supports are shown apart and never as certain. A synthesis
 * (`/reflect`) is a separate action the user confirms. A document's text is read only on
 * "Belgeyi aç".
 */
export function KnowledgeExplorer({
  status,
  statusFailed,
  knowledgeOff,
  sources,
  banks,
  onSearch,
  searching,
  searchStartedAt,
  searchStages,
  onCancelSearch,
  searchCancelled,
  onRetrySearch,
  recallLimitMs,
  result,
  searchError,
  onReflect,
  reflecting,
  reflectStartedAt,
  onCancelReflect,
  reflectCancelled,
  reflectLimitMs,
  reflection,
  reflectError,
  onOpenDocument,
  openDocument,
  document,
  documentError,
  onCloseDocument,
  onOpenSettings,
  disabled,
}: KnowledgeExplorerProps) {
  const [question, setQuestion] = useState('');
  const [areas, setAreas] = useState<KnowledgeLogicalArea[]>([]);
  const [sourceIds, setSourceIds] = useState<string[]>([]);
  const [bankIds, setBankIds] = useState<string[]>([]);

  if (knowledgeOff) {
    return (
      <div
        className="flex justify-center rounded-md border border-line bg-panel px-4 py-10"
        role="status"
        data-testid="knowledge-explorer-off"
      >
        <EmptyState
          icon={<PowerOff aria-hidden="true" />}
          title={t('knowledge.explorer.disabledTitle')}
          description={t('knowledge.explorer.disabledBody')}
          actions={
            onOpenSettings ? (
              <Button onClick={onOpenSettings} data-testid="knowledge-explorer-open-settings">
                {t('knowledge.explorer.openSettings')}
              </Button>
            ) : undefined
          }
        />
      </div>
    );
  }

  const trimmed = question.trim();
  const valid = trimmed.length >= QUESTION_MIN && trimmed.length <= QUESTION_MAX;
  const activeBanks = (banks ?? []).filter((bank) => bank.active);
  const attachedBanks = new Set(
    (banks ?? []).filter((bank) => bank.origin === 'attached').map((bank) => bank.bank),
  );
  const enabledSources = sources.filter((source) => source.enabled && source.state === 'active');

  function submit(event: FormEvent) {
    event.preventDefault();
    if (!valid || disabled || searching) return;
    onSearch({
      question: trimmed,
      ...(areas.length > 0 ? { areas } : {}),
      ...(sourceIds.length > 0 ? { sourceIds } : {}),
      ...(bankIds.length > 0 ? { banks: bankIds } : {}),
    });
  }

  // K-423: what the banks that answered had brought when the search was stopped or broke off.
  const kept = (retry: (() => void) | undefined) =>
    result === null ? null : (
      <RecallResult
        recall={result}
        attachedBanks={attachedBanks}
        onOpenDocument={onOpenDocument}
        onRetry={retry}
        disabled={disabled}
      />
    );
  const reflectBank = result ? defaultReflectBank(result) : null;
  const canReflect =
    result !== null &&
    reflectBank !== null &&
    result.status !== 'disabled' &&
    result.status !== 'denied' &&
    result.status !== 'unavailable';

  return (
    <div className="flex flex-col gap-4" data-testid="knowledge-explorer">
      {status !== undefined && status.enabled && !status.available ? (
        <Notice tone="warning" testId="knowledge-explorer-unavailable">
          {t('knowledge.explorer.unavailableNote')}
        </Notice>
      ) : null}
      {statusFailed ? (
        <Notice tone="info" testId="knowledge-explorer-status-unread">
          {t('knowledge.explorer.statusUnread')}
        </Notice>
      ) : null}
      {/* K-467: on a wide page the question stays at the left (and in view while the answer is
          read) and the answer takes the rest; on a narrow one they stack as before. */}
      <div className="grid grid-cols-1 items-start gap-4 @5xl:grid-cols-[minmax(0,26rem)_minmax(0,1fr)]">
        <Panel
          title={t('knowledge.explorer.title')}
          className="@5xl:sticky @5xl:top-5"
          data-testid="knowledge-explorer-form-panel"
        >
          <form
            className="flex flex-col gap-4"
            onSubmit={submit}
            data-testid="knowledge-explorer-form"
          >
            <p className="text-sm text-pretty text-fg-secondary">{t('knowledge.explorer.intro')}</p>
            <Textarea
              label={t('knowledge.explorer.question')}
              hint={t('knowledge.explorer.questionHint')}
              placeholder={t('knowledge.explorer.questionPlaceholder')}
              value={question}
              maxLength={QUESTION_MAX}
              rows={2}
              onChange={(event) => setQuestion(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
                  event.preventDefault();
                  event.currentTarget.form?.requestSubmit();
                }
              }}
              disabled={disabled}
              data-testid="knowledge-explorer-question"
            />
            <details className="group" data-testid="knowledge-explorer-filters">
              <summary className="cursor-pointer text-sm text-fg-secondary">
                {t('knowledge.explorer.filters')}
              </summary>
              <div className="mt-3 flex flex-col gap-3">
                <p className="text-xs text-fg-muted">{t('knowledge.explorer.allHint')}</p>
                <ChipChecks
                  legend={t('knowledge.explorer.areas')}
                  options={AREAS.map((area) => ({
                    value: area,
                    label: t(`knowledge.area.${area}`),
                  }))}
                  value={areas}
                  onChange={setAreas}
                  testId="knowledge-explorer-areas"
                  disabled={disabled}
                />
                <ChipChecks
                  legend={t('knowledge.explorer.sources')}
                  options={enabledSources.map((source) => ({
                    value: source.id,
                    label: source.name,
                  }))}
                  value={sourceIds}
                  onChange={setSourceIds}
                  testId="knowledge-explorer-sources"
                  disabled={disabled}
                  empty={t('knowledge.settings.noSources')}
                />
                {banks === null ? (
                  <p
                    className="text-xs text-fg-muted"
                    data-testid="knowledge-explorer-banks-unread"
                  >
                    {t('knowledge.explorer.banksUnread')}
                  </p>
                ) : banks === undefined ? (
                  <Skeleton className="h-3 w-64 max-w-full" />
                ) : (
                  <ChipChecks
                    legend={t('knowledge.explorer.banks')}
                    options={activeBanks.map((bank) => ({
                      value: bank.bank,
                      label: bank.bank,
                      mono: true,
                    }))}
                    value={bankIds}
                    onChange={setBankIds}
                    testId="knowledge-explorer-banks"
                    disabled={disabled}
                    empty={t('knowledge.explorer.noBanks')}
                  />
                )}
              </div>
            </details>
            <div>
              <Button
                type="submit"
                variant="primary"
                disabled={!valid || disabled}
                loading={searching}
                data-testid="knowledge-explorer-search"
              >
                {t('knowledge.explorer.search')}
              </Button>
            </div>
          </form>
        </Panel>

        <div className="flex min-w-0 flex-col gap-4">
          {searching ? (
            <>
              <Panel
                title={t('knowledge.explorer.resultTitle')}
                aria-busy="true"
                data-testid="knowledge-explorer-loading"
              >
                {searchStartedAt === null || searchStartedAt === undefined ? (
                  <div
                    className="flex flex-col gap-3"
                    role="status"
                    aria-label={t('knowledge.explorer.loading')}
                  >
                    <Skeleton className="h-3 w-80 max-w-full" />
                    <Skeleton className="h-3 w-64 max-w-full" />
                  </div>
                ) : (
                  <AskProgress
                    startedAt={searchStartedAt}
                    limitMs={recallLimitMs}
                    label={t('knowledge.explorer.loading')}
                    onCancel={onCancelSearch}
                    stages={searchStages}
                    testId="knowledge-explorer-progress"
                  />
                )}
              </Panel>
              {/* K-423: what the banks that answered found, while the others are still searched. */}
              {result !== null ? (
                <RecallResult
                  recall={result}
                  soFar
                  attachedBanks={attachedBanks}
                  onOpenDocument={onOpenDocument}
                  disabled={disabled}
                />
              ) : null}
            </>
          ) : searchError && knowledgeSlowness(searchError) !== null ? (
            <>
              <SlowNotice
                kind={knowledgeSlowness(searchError)!}
                search
                onRetry={onRetrySearch}
                disabled={disabled}
                testId="knowledge-explorer-slow"
              />
              {kept(undefined)}
            </>
          ) : searchError ? (
            <>
              <Panel data-testid="knowledge-explorer-error">
                <FailureText
                  title={t('knowledge.explorer.error')}
                  error={searchError}
                  testId="knowledge-explorer-error-text"
                />
              </Panel>
              {kept(onRetrySearch)}
            </>
          ) : searchCancelled ? (
            // The user's own stop (K-240): the server gives up too, so this is no "unavailable". The
            // stages the server still tells (skipped: cancelled) are shown under it.
            <>
              <div
                className="flex flex-col items-center gap-3 rounded-md border border-line bg-panel px-4 py-8"
                role="status"
                data-testid="knowledge-explorer-cancelled"
              >
                <EmptyState
                  icon={<Compass aria-hidden="true" />}
                  title={t('knowledge.explorer.cancelled')}
                />
                <QueryStages
                  stages={searchStages ?? []}
                  testId="knowledge-explorer-cancelled-stages"
                />
              </div>
              {kept(onRetrySearch)}
            </>
          ) : result === null ? (
            <div
              className="flex justify-center rounded-md border border-line bg-panel px-4 py-10 @5xl:py-20"
              data-testid="knowledge-explorer-idle"
            >
              <EmptyState
                icon={<Compass aria-hidden="true" />}
                title={t('knowledge.explorer.idle')}
              />
            </div>
          ) : (
            <>
              <RecallResult
                recall={result}
                attachedBanks={attachedBanks}
                onOpenDocument={onOpenDocument}
                onRetry={onRetrySearch}
                disabled={disabled}
              />
              {canReflect && reflectBank !== null ? (
                <Synthesis
                  key={result.queryId}
                  banks={result.applied.banks.length > 0 ? result.applied.banks : [reflectBank]}
                  initialBank={reflectBank}
                  onReflect={onReflect}
                  reflecting={reflecting}
                  reflectStartedAt={reflectStartedAt}
                  reflectLimitMs={reflectLimitMs}
                  codeExternal={status?.codePolicy?.external === true}
                  onCancelReflect={onCancelReflect}
                  reflectCancelled={reflectCancelled}
                  reflection={reflection}
                  error={reflectError}
                  onOpenDocument={onOpenDocument}
                  disabled={disabled}
                />
              ) : null}
            </>
          )}

          {openDocument !== null ? (
            <DocumentPreview
              documentId={openDocument.documentId}
              content={
                document === null
                  ? null
                  : {
                      documentId: document.document.documentId,
                      bank: document.document.bank,
                      text: document.text,
                      truncated: document.truncated,
                    }
              }
              error={document === null ? documentError : null}
              onClose={onCloseDocument}
            />
          ) : null}
        </div>
      </div>
    </div>
  );
}
