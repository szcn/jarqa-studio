import { HttpExchangeContent, type Assertion, type Evidence } from '@studio/contracts';
import { Download, ListTree, ShieldCheck } from 'lucide-react';
import { useRef, useState } from 'react';
import { evidenceContentUrl } from '../../../api/evidence';
import { useEvidence, useRunAssertions, useRunEvidence } from '../../../api/runQueries';
import { Badge, Button, buttonClass, Select, type SelectOption, type Tone } from '../../../ds';
import { t } from '../../../i18n';
import { cx } from '../../../lib/cx';
import { formatDateTime } from '../../../lib/format';
import { summarizeAssertions } from '../../../runs/model';
import type { WorkspacePanelProps } from '../../registry';
import { usePanelWorkspace } from '../../store';
import { ActiveStep } from '../context/ActiveStep';
import { LargeText } from '../context/LargeText';
import {
  ContentError,
  exchangeSummary,
  formatBytes,
  formatMs,
  GoneNotice,
  SensitiveGate,
  showRunPanel,
  useEvidenceJson,
} from '../evidence/shared';
import { AssertionItem } from '../matrix/AssertionItem';
import { Muted, PanelError, PanelLoading, PanelMessage, Section } from '../parts';

const ALL = 'all';
/** Status filter: a class of status codes, or the exchanges that got no answer. */
export const STATUS_CLASSES = ['2xx', '3xx', '4xx', '5xx', 'none'] as const;
export type StatusClass = (typeof STATUS_CLASSES)[number];

export function statusClass(status: number | null): StatusClass | null {
  if (status === null) return 'none';
  const digit = Math.floor(status / 100);
  return digit >= 2 && digit <= 5 ? (`${digit}xx` as StatusClass) : null;
}

/**
 * The tone of a status code. A code is a fact about the answer, not a test result: a 404 may
 * be exactly what a test expects, so no code is ever green or red; 4xx/5xx and "no answer"
 * only stand out.
 */
const statusTone = (status: number | null): Tone =>
  status === null || status >= 400 ? 'warning' : 'neutral';

/** The path and query of an address, to fit a list row; the whole address when it has none. */
function shortUrl(url: string): string {
  try {
    const parsed = new URL(url);
    return `${parsed.pathname}${parsed.search}`;
  } catch {
    return url;
  }
}

function Headers({ headers, label }: { headers: Record<string, string>; label: string }) {
  const entries = Object.entries(headers);
  if (entries.length === 0) return <Muted>{t('apiInspector.noHeaders')}</Muted>;
  return (
    <div className="overflow-x-auto rounded-md border border-line">
      <table aria-label={label} className="w-full border-collapse text-left font-mono text-xs">
        <tbody>
          {entries.map(([name, value]) => (
            <tr
              key={name}
              className="border-b border-line-subtle transition-colors motion-fast last:border-b-0 hover:bg-hover"
            >
              <th
                scope="row"
                className="px-2.5 py-1.5 align-top font-normal whitespace-nowrap text-fg-secondary"
              >
                {name}
              </th>
              <td className="w-full px-2.5 py-1.5 break-all text-fg-body">{value}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** A body as the server stored it (masked, cut at 256 kB). JSON is indented; nothing is unmasked. */
function Body({ body, binary, label }: { body: string | null; binary: boolean; label: string }) {
  if (body === null || body === '') {
    return <Muted>{t(binary ? 'apiInspector.binaryBody' : 'apiInspector.noBody')}</Muted>;
  }
  // Bounded: a long body is drawn 200 kB at a time and only re-indented when it is short.
  return (
    <LargeText
      text={body}
      json
      label={label}
      copyLabel={t('apiInspector.copyBody')}
      maxHeightClass="max-h-96"
    />
  );
}

const subheading = 'text-xs text-fg-secondary';
const NO_ASSERTIONS: Assertion[] = [];

function Exchange({ evidence }: { evidence: Evidence }) {
  const store = usePanelWorkspace();
  const [revealed, setRevealed] = useState(false);
  const readable = !evidence.missing && (!evidence.sensitive || revealed);
  const query = useEvidenceJson(evidence.id, HttpExchangeContent, readable, evidence.sensitive);
  const assertions = useRunAssertions(
    evidence.stepId === null ? null : evidence.runId,
    evidence.caseId === null ? {} : { caseId: evidence.caseId },
  );
  const own = (assertions.data ?? NO_ASSERTIONS).filter(
    (assertion) => assertion.stepId === evidence.stepId,
  );

  const summary = exchangeSummary(evidence);
  const verdicts = assertions.data === undefined ? null : summarizeAssertions(own);
  const failedCount = verdicts === null ? 0 : verdicts.deterministic.failed + verdicts.ai.failed;
  const passedCount = verdicts === null ? 0 : verdicts.deterministic.passed + verdicts.ai.passed;
  /*
   * The API step at a glance (FAZ 5): the request line, the status, how long it took and how
   * its assertions ended, above the step that sent it. The numbers are the stored metadata and
   * the recorded assertions of the same step; the full request and answer follow below.
   */
  const glance = (
    <div className="flex min-w-0 flex-col gap-2" data-testid="api-step">
      <dl
        className="flex min-w-0 flex-wrap items-center gap-x-4 gap-y-1.5 rounded-sm border border-line bg-panel px-3 py-2 text-xs"
        data-testid="api-step-summary"
      >
        <div className="flex min-w-0 items-center gap-1.5">
          <dt className="sr-only">{t('apiInspector.request')}</dt>
          <dd className="flex min-w-0 items-center gap-1.5">
            {summary.method === null ? null : <Badge>{summary.method}</Badge>}
            <span className="min-w-0 font-mono break-all text-fg" lang="en">
              {summary.url === null ? evidence.title : shortUrl(summary.url)}
            </span>
          </dd>
        </div>
        <div className="flex items-center gap-1.5">
          <dt className={subheading}>{t('apiInspector.status')}:</dt>
          <dd>
            <Badge tone={statusTone(summary.status)}>
              {summary.status === null ? t('apiInspector.noResponse') : summary.status}
            </Badge>
          </dd>
        </div>
        {summary.durationMs === null ? null : (
          <div className="flex items-center gap-1.5">
            <dt className={subheading}>{t('apiInspector.duration')}:</dt>
            <dd className="font-mono text-fg-body" data-testid="api-step-duration">
              {formatMs(summary.durationMs)}
            </dd>
          </div>
        )}
        {evidence.stepId === null ? null : (
          <div className="flex items-center gap-1.5">
            <dt className={subheading}>{t('apiInspector.assertions')}:</dt>
            <dd
              data-testid="api-step-verdict"
              data-failed={verdicts === null ? undefined : failedCount}
              data-total={verdicts === null ? undefined : own.length}
              className="flex items-center gap-1.5 text-fg-body"
            >
              {verdicts === null ? (
                t(assertions.isError ? 'matrix.loadError' : 'matrix.loading')
              ) : own.length === 0 ? (
                t('context.api.noAssertions')
              ) : (
                <>
                  {t('matrix.counts', { passed: passedCount, total: own.length })}
                  {failedCount > 0 ? (
                    <Badge tone="failure">
                      {t('matrix.countsFailed', { failed: failedCount })}
                    </Badge>
                  ) : null}
                </>
              )}
            </dd>
          </div>
        )}
      </dl>
      {evidence.stepId === null ? null : (
        <ActiveStep runId={evidence.runId} stepId={evidence.stepId} strict />
      )}
    </div>
  );

  const actions = (
    <div className="flex flex-wrap items-center gap-1.5">
      {evidence.stepId !== null ? (
        <Button
          size="sm"
          icon={<ListTree className="size-3.5" aria-hidden="true" />}
          onClick={() =>
            showRunPanel(store, 'execution_timeline', evidence.runId, { stepId: evidence.stepId! })
          }
        >
          {t('evidence.relatedStep')}
        </Button>
      ) : null}
      {evidence.sensitive && revealed ? (
        // Hiding also drops what was read from memory (`useEvidenceJson`).
        <Button
          size="sm"
          variant="ghost"
          onClick={() => setRevealed(false)}
          data-testid="exchange-sensitive-hide"
        >
          {t('evidence.sensitive.hide')}
        </Button>
      ) : null}
      {evidence.missing ? null : (
        <a
          href={evidenceContentUrl(evidence.id, { download: true })}
          download
          aria-label={t('evidence.downloadNamed', { title: evidence.title })}
          className={buttonClass('secondary', 'sm')}
        >
          <Download className="size-3.5" aria-hidden="true" />
          {t('evidence.download')}
        </a>
      )}
    </div>
  );

  let content;
  if (evidence.missing) content = <GoneNotice />;
  else if (!readable) content = <SensitiveGate onShow={() => setRevealed(true)} />;
  else if (query.data === undefined) {
    content = query.isError ? (
      <ContentError error={query.error} onRetry={() => void query.refetch()} />
    ) : (
      <p className="text-sm text-fg-muted" role="status">
        {t('apiInspector.loading')}
      </p>
    );
  } else if (query.data.kind === 'gone') content = <GoneNotice />;
  else {
    const { request, response, failure, durationMs, startedAt } = query.data.data;
    content = (
      <>
        <p
          className="flex items-start gap-2 text-xs text-fg-secondary"
          data-testid="api-masked-note"
        >
          <ShieldCheck className="mt-px size-3.5 shrink-0" aria-hidden="true" />
          {t('apiInspector.masked')}
        </p>

        <Section title={t('apiInspector.request')}>
          <div data-testid="api-request" className="flex min-w-0 flex-col gap-2">
            <p className="flex min-w-0 flex-wrap items-baseline gap-2">
              <Badge>{request.method}</Badge>
              <span className="min-w-0 font-mono text-xs break-all text-fg" lang="en">
                {request.url}
              </span>
            </p>
            <span className={subheading}>{t('apiInspector.headers')}</span>
            <Headers
              headers={request.headers}
              label={t('apiInspector.headersOf', { part: t('apiInspector.request') })}
            />
            <span className={subheading}>{t('apiInspector.body')}</span>
            <Body body={request.body} binary={false} label={t('apiInspector.request')} />
          </div>
        </Section>

        <Section title={t('apiInspector.response')}>
          <div data-testid="api-response" className="flex min-w-0 flex-col gap-2">
            <dl className="flex flex-wrap items-center gap-x-4 gap-y-1.5 text-sm">
              <div className="flex items-center gap-1.5">
                <dt className={subheading}>{t('apiInspector.status')}:</dt>
                <dd className="flex items-center gap-1.5" data-testid="api-status">
                  {response === null ? (
                    <Badge tone="warning">{t('apiInspector.noResponse')}</Badge>
                  ) : (
                    <>
                      <Badge tone={statusTone(response.status)}>{response.status}</Badge>
                      <span className="font-mono text-xs text-fg-body">{response.statusText}</span>
                    </>
                  )}
                </dd>
              </div>
              <div className="flex items-center gap-1.5">
                <dt className={subheading}>{t('apiInspector.duration')}:</dt>
                <dd className="font-mono text-xs text-fg-body">{formatMs(durationMs)}</dd>
              </div>
              {response === null ? null : (
                <div className="flex items-center gap-1.5">
                  <dt className={subheading}>{t('apiInspector.size')}:</dt>
                  <dd className="font-mono text-xs text-fg-body">
                    {formatBytes(response.sizeBytes)}
                  </dd>
                </div>
              )}
              <div className="flex items-center gap-1.5">
                <dt className={subheading}>{t('apiInspector.startedAt')}:</dt>
                <dd className="text-xs text-fg-body">{formatDateTime(startedAt)}</dd>
              </div>
            </dl>
            {failure === null ? null : (
              <p
                className="text-sm break-words text-fg-body"
                role="status"
                data-testid="api-failure"
              >
                <span className="text-warning">{t(`apiInspector.failure.${failure.kind}`)}</span>
                {failure.message === '' ? null : ` · ${failure.message}`}
              </p>
            )}
            {response === null ? null : (
              <>
                <span className={subheading}>{t('apiInspector.headers')}</span>
                <Headers
                  headers={response.headers}
                  label={t('apiInspector.headersOf', { part: t('apiInspector.response') })}
                />
                <span className={subheading}>{t('apiInspector.body')}</span>
                <Body
                  body={response.body}
                  binary={response.body === null && response.sizeBytes > 0}
                  label={t('apiInspector.response')}
                />
                {response.truncated ? (
                  <p className="text-xs text-warning" data-testid="api-truncated">
                    {t('apiInspector.truncated')}
                  </p>
                ) : null}
              </>
            )}
          </div>
        </Section>
      </>
    );
  }

  return (
    <article
      data-testid="api-exchange"
      data-evidence={evidence.id}
      className="flex min-w-0 flex-col gap-4"
    >
      <header className="flex flex-col gap-2">
        <h4 className="text-sm font-semibold break-words text-fg">{evidence.title}</h4>
        {actions}
      </header>
      {glance}
      {content}
      {evidence.stepId === null ? null : (
        <Section
          title={t('apiInspector.assertions')}
          count={assertions.data ? own.length : undefined}
        >
          {assertions.data === undefined ? (
            assertions.isError ? (
              <Muted>{t('matrix.loadError')}</Muted>
            ) : (
              <Muted>{t('matrix.loading')}</Muted>
            )
          ) : own.length === 0 ? (
            <Muted>{t('apiInspector.noAssertions')}</Muted>
          ) : (
            <ul className="flex min-w-0 flex-col gap-2" data-testid="api-assertions">
              {own.map((assertion) => (
                <AssertionItem key={assertion.id} assertion={assertion} />
              ))}
            </ul>
          )}
        </Section>
      )}
    </article>
  );
}

function Inspector({ target }: { target: WorkspacePanelProps['panel']['target'] }) {
  const targetEvidenceId = target.evidenceId ?? null;
  const [selectedId, setSelectedId] = useState<string | null>(targetEvidenceId);
  const [method, setMethod] = useState<string>(ALL);
  const [status, setStatus] = useState<StatusClass | typeof ALL>(ALL);
  // The panel was pointed at another exchange (a link from an assertion): follow it.
  const [seenTarget, setSeenTarget] = useState(targetEvidenceId);
  if (seenTarget !== targetEvidenceId) {
    setSeenTarget(targetEvidenceId);
    setSelectedId(targetEvidenceId);
    setMethod(ALL);
    setStatus(ALL);
  }

  // Without a run on the panel, the evidence itself names its run.
  const lone = useEvidence(target.runId === undefined ? targetEvidenceId : null);
  const runId = target.runId ?? lone.data?.runId ?? null;
  const list = useRunEvidence(runId, { type: 'http_exchange' });
  const detail = useRef<HTMLDivElement>(null);

  if (runId === null) {
    if (lone.isError) return <PanelError error={lone.error} onRetry={() => void lone.refetch()} />;
    return <PanelLoading />;
  }
  if (list.data === undefined) {
    if (list.isError) return <PanelError error={list.error} onRetry={() => void list.refetch()} />;
    return <PanelLoading />;
  }
  const items = list.data;
  if (items.length === 0) return <PanelMessage title={t('apiInspector.empty')} />;

  const rows = items.map((evidence) => ({ evidence, ...exchangeSummary(evidence) }));
  const methods = [...new Set(rows.map((item) => item.method).filter((value) => value !== null))];
  const classes = STATUS_CLASSES.filter((value) =>
    rows.some((item) => statusClass(item.status) === value),
  );
  const activeMethod = method !== ALL && !methods.includes(method) ? ALL : method;
  const activeStatus = status !== ALL && !classes.includes(status) ? ALL : status;
  const visible = rows.filter(
    (item) =>
      (activeMethod === ALL || item.method === activeMethod) &&
      (activeStatus === ALL || statusClass(item.status) === activeStatus),
  );
  const methodOptions: SelectOption<string>[] = [
    { value: ALL, label: t('apiInspector.filter.allMethods') },
    ...methods.map((value) => ({ value, label: value })),
  ];
  const statusOptions: SelectOption<StatusClass | typeof ALL>[] = [
    { value: ALL, label: t('apiInspector.filter.allStatuses') },
    ...classes.map((value) => ({ value, label: t(`apiInspector.filter.status.${value}`) })),
  ];

  // Opened from a step: its first exchange, until the user picks one.
  const fromStep =
    selectedId === null && target.stepId !== undefined
      ? (items.find((item) => item.stepId === target.stepId)?.id ?? null)
      : null;
  const currentId = selectedId ?? fromStep;
  const selected = items.find((item) => item.id === currentId);

  function select(id: string) {
    setSelectedId(id);
    requestAnimationFrame(() => detail.current?.scrollIntoView?.({ block: 'nearest' }));
  }

  return (
    <div className="@container min-w-0 p-4" data-testid="api-inspector">
      <div className="grid min-w-0 grid-cols-1 gap-4 @3xl:grid-cols-[20rem_minmax(0,1fr)]">
        <div className="flex min-w-0 flex-col gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <span className="mr-auto text-xs font-medium text-fg-secondary">
              {t('apiInspector.exchanges')}{' '}
              <span className="font-mono text-fg-muted">
                {visible.length === rows.length
                  ? rows.length
                  : t('apiInspector.filter.shown', { shown: visible.length, total: rows.length })}
              </span>
            </span>
            <Select
              value={activeMethod}
              onValueChange={setMethod}
              options={methodOptions}
              aria-label={t('apiInspector.filter.method')}
              data-testid="api-method-filter"
              className="min-w-28"
            />
            <Select<StatusClass | typeof ALL>
              value={activeStatus}
              onValueChange={setStatus}
              options={statusOptions}
              aria-label={t('apiInspector.filter.statusLabel')}
              data-testid="api-status-filter"
              className="min-w-28"
            />
          </div>
          {visible.length === 0 ? (
            <Muted>{t('apiInspector.filter.none')}</Muted>
          ) : (
            <ul
              aria-label={t('apiInspector.exchanges')}
              data-testid="api-list"
              className="flex max-h-72 min-w-0 flex-col overflow-y-auto rounded-sm border border-line @3xl:max-h-none"
            >
              {visible.map(({ evidence, method: verb, url, status: code, durationMs }) => {
                const current = evidence.id === currentId;
                return (
                  <li
                    key={evidence.id}
                    className="border-b border-line-subtle transition-colors motion-fast last:border-b-0 hover:bg-hover"
                  >
                    <button
                      type="button"
                      aria-current={current ? 'true' : undefined}
                      data-evidence={evidence.id}
                      data-method={verb ?? ''}
                      data-status={code ?? 'none'}
                      title={url ?? undefined}
                      onClick={() => select(evidence.id)}
                      className={cx(
                        'flex w-full min-w-0 flex-col gap-1 px-3 py-2 text-left transition-colors motion-fast hover:bg-hover focus-visible:-outline-offset-2',
                        current ? 'bg-raised' : 'bg-panel',
                      )}
                    >
                      <span className="flex min-w-0 flex-wrap items-center gap-1.5">
                        {verb === null ? null : <Badge>{verb}</Badge>}
                        <Badge tone={statusTone(code)}>
                          {code === null ? t('apiInspector.noResponse') : code}
                        </Badge>
                        {durationMs === null ? null : (
                          <span className="font-mono text-xs text-fg-muted">
                            {formatMs(durationMs)}
                          </span>
                        )}
                        {evidence.missing ? <Badge>{t('evidence.goneBadge')}</Badge> : null}
                      </span>
                      <span className="min-w-0 font-mono text-xs break-all text-fg" lang="en">
                        {url === null ? evidence.title : shortUrl(url)}
                      </span>
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </div>

        <div ref={detail} className="min-w-0 scroll-mt-4">
          {selected ? (
            <Exchange key={selected.id} evidence={selected} />
          ) : currentId === null ? (
            <Muted>{t('apiInspector.selectHint')}</Muted>
          ) : (
            <p className="text-sm text-fg-secondary" role="alert" data-testid="api-not-found">
              {t('apiInspector.notFound')}
            </p>
          )}
        </div>
      </div>
    </div>
  );
}

/**
 * `api_inspector` panel. Target: `runId` (optionally `stepId`: open on that step's request)
 * and/or `evidenceId` of an `http_exchange`.
 *
 * The HTTP requests a run sent, one at a time: the request, the answer and the assertions the
 * server made on it. Everything shown is what the server stored: headers and fields it masked
 * stay masked (there is nothing here that could unmask them), and a body is drawn as text.
 */
export default function ApiInspectorPanel({ panel }: WorkspacePanelProps) {
  const { runId, evidenceId } = panel.target;
  if (runId === undefined && evidenceId === undefined) {
    return <PanelMessage title={t('apiInspector.noTarget')} />;
  }
  return <Inspector key={runId ?? `evidence:${evidenceId}`} target={panel.target} />;
}
