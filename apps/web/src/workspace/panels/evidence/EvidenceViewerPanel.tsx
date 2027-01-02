import {
  ConsoleContent,
  NetworkContent,
  type Evidence,
  type EvidenceType,
  type RunStep,
} from '@studio/contracts';
import { ArrowLeftRight, Download, ListTree, Table2 } from 'lucide-react';
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { evidenceApi, evidenceContentUrl } from '../../../api/evidence';
import { useEvidence, useRunEvidence, useRunSteps, useTestRun } from '../../../api/runQueries';
import {
  Badge,
  Button,
  buttonClass,
  Select,
  StatusIndicator,
  type SelectOption,
  type Tone,
} from '../../../ds';
import { t } from '../../../i18n';
import { cx } from '../../../lib/cx';
import { formatDateTime, formatTime } from '../../../lib/format';
import type { WorkspacePanelProps } from '../../registry';
import { usePanelWorkspace } from '../../store';
import { LargeText } from '../context/LargeText';
import { Muted, PanelError, PanelLoading, PanelMessage } from '../parts';
import {
  ContentError,
  formatBytes,
  formatMs,
  GoneNotice,
  SensitiveGate,
  showRunPanel,
  useEvidenceJson,
  useEvidenceSlices,
} from './shared';
import { brandCase } from '../../../lib/brandCase';

const ALL = 'all';
type TypeFilter = EvidenceType | typeof ALL;

/** Types with no preview here: the file is only offered as a download. */
const DOWNLOAD_ONLY: ReadonlySet<EvidenceType> = new Set(['trace', 'download']);

const timeOf = (iso: string) => formatTime(new Date(iso));

/* ---- Previews ---- */

function ContentLoading() {
  return (
    <p className="text-sm text-fg-muted" role="status">
      {t('evidence.contentLoading')}
    </p>
  );
}

/**
 * A screenshot, drawn by the browser from the same origin (`<img src>`; no blob, no inline
 * data). When it does not load, the file is asked for once more to tell "the file is gone"
 * (410) from a real failure.
 */
function ImagePreview({ evidence }: { evidence: Evidence }) {
  const [state, setState] = useState<'image' | 'checking' | 'gone' | { error: unknown }>('image');
  const [attempt, setAttempt] = useState(0);
  const [zoom, setZoom] = useState(false);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  function explain() {
    setState('checking');
    evidenceApi.content(evidence.id).then(
      (file) => {
        if (!alive.current) return;
        setState(file.kind === 'gone' ? 'gone' : { error: null });
      },
      (error: unknown) => {
        if (alive.current) setState({ error });
      },
    );
  }

  if (state === 'gone') return <GoneNotice />;
  if (state === 'checking') return <ContentLoading />;
  if (state !== 'image') {
    return (
      <ContentError
        error={state.error}
        onRetry={() => {
          setAttempt((value) => value + 1);
          setState('image');
        }}
      />
    );
  }
  return (
    <div className="max-h-[78vh] overflow-auto rounded-md border border-line bg-sunken p-2">
      {/* Büyüt/küçült gerçek bir düğme: fareyle tıklama kadar klavye (Enter/Space) ve odak da
          çalışır; aria-pressed yakınlaştırma durumunu, aria-label eylemi ekran okuyucuya bildirir. */}
      <button
        type="button"
        onClick={() => setZoom((value) => !value)}
        aria-pressed={zoom}
        aria-label={t(zoom ? 'evidence.zoomOut' : 'evidence.zoomIn')}
        className={cx(
          'mx-auto block rounded-sm focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus',
          zoom ? 'cursor-zoom-out' : 'cursor-zoom-in',
        )}
      >
        <img
          key={attempt}
          src={evidenceContentUrl(evidence.id)}
          alt={t('evidence.screenshotAlt', { title: evidence.title })}
          data-testid="evidence-image"
          className={cx(
            'block',
            zoom ? 'h-auto max-w-none' : 'h-auto max-h-[72vh] w-auto max-w-full',
          )}
          onError={explain}
        />
      </button>
    </div>
  );
}

/** Text evidence: an ARIA snapshot, a log, a summary; JSON files are indented. Text only. */
function TextPreview({ evidence, json }: { evidence: Evidence; json: boolean }) {
  // Read a slice at a time: a long log is never downloaded whole (`useEvidenceSlices`). What
  // was read of a sensitive file is dropped when it is hidden again.
  const { query, joined } = useEvidenceSlices(evidence.id, { sensitive: evidence.sensitive });
  if (joined === undefined) {
    if (query.isError) {
      return <ContentError error={query.error} onRetry={() => void query.refetch()} />;
    }
    return <ContentLoading />;
  }
  if (joined.kind === 'gone') return <GoneNotice />;
  if (joined.text === '' && !query.hasNextPage) return <Muted>{t('evidence.emptyFile')}</Muted>;
  return (
    <LargeText
      text={joined.text}
      json={json}
      label={t(`evidence.type.${evidence.type}`)}
      copyLabel={t('common.copy')}
      maxHeightClass="max-h-[32rem]"
      remote={{
        totalBytes: joined.totalBytes,
        loadedBytes: joined.loadedBytes,
        hasMore: query.hasNextPage,
        loading: query.isFetchingNextPage,
        failed: query.isFetchNextPageError,
        loadMore: () => void query.fetchNextPage(),
      }}
    />
  );
}

const cell = 'px-2.5 py-1.5 align-top';
const headCell = 'kicker px-2.5 py-1.5 font-normal';

function DataTable({
  label,
  head,
  children,
  testId,
}: {
  label: string;
  head: readonly string[];
  children: ReactNode;
  testId: string;
}) {
  return (
    <div className="overflow-x-auto rounded-md border border-line">
      <table
        aria-label={label}
        data-testid={testId}
        className="w-full border-collapse text-left text-xs"
      >
        <thead>
          <tr className="border-b border-line bg-panel">
            {head.map((title) => (
              <th key={title} scope="col" className={headCell}>
                {brandCase(title)}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>{children}</tbody>
      </table>
    </div>
  );
}

const row =
  'border-b border-line-subtle transition-colors motion-fast last:border-b-0 hover:bg-hover';
const CONSOLE_TONE: Record<ConsoleContent['entries'][number]['level'], Tone> = {
  error: 'failure',
  warning: 'warning',
  info: 'neutral',
};
const NETWORK_TONE: Record<NetworkContent['entries'][number]['outcome'], Tone> = {
  ok: 'neutral',
  http_error: 'warning',
  failed: 'failure',
  blocked: 'warning',
};

function ConsolePreview({ evidence }: { evidence: Evidence }) {
  const query = useEvidenceJson(evidence.id, ConsoleContent, true, evidence.sensitive);
  if (query.data === undefined) {
    if (query.isError) {
      return <ContentError error={query.error} onRetry={() => void query.refetch()} />;
    }
    return <ContentLoading />;
  }
  if (query.data.kind === 'gone') return <GoneNotice />;
  const { entries } = query.data.data;
  if (entries.length === 0) return <Muted>{t('evidence.console.empty')}</Muted>;
  return (
    <DataTable
      testId="evidence-console"
      label={t('evidence.type.console')}
      head={[
        t('evidence.console.column.time'),
        t('evidence.console.column.level'),
        t('evidence.console.column.text'),
      ]}
    >
      {entries.map((entry, index) => (
        <tr key={index} data-level={entry.level} className={row}>
          <td className={cx(cell, 'font-mono whitespace-nowrap text-fg-muted')}>
            {timeOf(entry.at)}
          </td>
          <td className={cell}>
            <StatusIndicator
              tone={CONSOLE_TONE[entry.level]}
              label={t(`evidence.console.level.${entry.level}`)}
            />
          </td>
          <td className={cx(cell, 'w-full font-mono break-words whitespace-pre-wrap text-fg-body')}>
            {entry.text}
          </td>
        </tr>
      ))}
    </DataTable>
  );
}

function NetworkPreview({ evidence }: { evidence: Evidence }) {
  const query = useEvidenceJson(evidence.id, NetworkContent, true, evidence.sensitive);
  if (query.data === undefined) {
    if (query.isError) {
      return <ContentError error={query.error} onRetry={() => void query.refetch()} />;
    }
    return <ContentLoading />;
  }
  if (query.data.kind === 'gone') return <GoneNotice />;
  const { entries } = query.data.data;
  if (entries.length === 0) return <Muted>{t('evidence.network.empty')}</Muted>;
  return (
    <DataTable
      testId="evidence-network"
      label={t('evidence.type.network')}
      head={[
        t('evidence.network.column.method'),
        t('evidence.network.column.url'),
        t('evidence.network.column.status'),
        t('evidence.network.column.type'),
        t('evidence.network.column.duration'),
      ]}
    >
      {entries.map((entry, index) => (
        <tr key={index} data-outcome={entry.outcome} className={row}>
          <td className={cx(cell, 'font-mono whitespace-nowrap text-fg')}>{entry.method}</td>
          <td className={cx(cell, 'w-full min-w-40 font-mono break-all text-fg-body')}>
            {entry.url}
          </td>
          <td className={cx(cell, 'whitespace-nowrap')}>
            <StatusIndicator
              tone={NETWORK_TONE[entry.outcome]}
              label={
                entry.status === null
                  ? t(`evidence.network.outcome.${entry.outcome}`)
                  : `${entry.status} · ${t(`evidence.network.outcome.${entry.outcome}`)}`
              }
            />
          </td>
          <td className={cx(cell, 'font-mono whitespace-nowrap text-fg-secondary')}>
            {entry.resourceType}
          </td>
          <td className={cx(cell, 'font-mono whitespace-nowrap text-fg-secondary')}>
            {entry.durationMs === null ? t('evidence.noDuration') : formatMs(entry.durationMs)}
          </td>
        </tr>
      ))}
    </DataTable>
  );
}

function Preview({ evidence }: { evidence: Evidence }) {
  switch (evidence.type) {
    case 'screenshot':
      return <ImagePreview evidence={evidence} />;
    case 'console':
      return <ConsolePreview evidence={evidence} />;
    case 'network':
      return <NetworkPreview evidence={evidence} />;
    case 'http_exchange':
    case 'test_definition':
      return <TextPreview evidence={evidence} json />;
    case 'page_snapshot':
    case 'log':
    case 'summary':
      return <TextPreview evidence={evidence} json={false} />;
    case 'trace':
    case 'download':
      return null;
  }
}

/* ---- One piece of evidence ---- */

/**
 * The file of a piece of evidence, as far as it may be drawn: gone, download only, behind the
 * sensitive gate, or its preview. Shared with the failure view (`context/FailureContext`),
 * which shows the evidence of a failed assertion's step beside the expected and actual values.
 * Mount it with `key={evidence.id}`: the "show" choice belongs to one piece of evidence.
 */
export function EvidenceBody({ evidence }: { evidence: Evidence }) {
  // A sensitive file is neither requested nor drawn until the user asks; the choice belongs
  // to this piece of evidence and is forgotten when another one is opened.
  const [revealed, setRevealed] = useState(false);
  if (evidence.missing) return <GoneNotice />;
  if (DOWNLOAD_ONLY.has(evidence.type)) {
    return (
      <p className="text-sm text-fg-secondary" data-testid="evidence-download-only">
        {t('evidence.downloadOnly')}
        {evidence.sensitive ? ` ${t('evidence.sensitive.downloadNote')}` : null}
      </p>
    );
  }
  if (evidence.sensitive && !revealed) return <SensitiveGate onShow={() => setRevealed(true)} />;
  return (
    <div className="flex min-w-0 flex-col gap-2" data-testid="evidence-preview">
      {evidence.sensitive ? (
        <div>
          <Button size="sm" variant="ghost" onClick={() => setRevealed(false)}>
            {t('evidence.sensitive.hide')}
          </Button>
        </div>
      ) : null}
      <Preview evidence={evidence} />
    </div>
  );
}

function Detail({
  evidence,
  step,
  caseTitle,
}: {
  evidence: Evidence;
  step: RunStep | undefined;
  caseTitle: string | undefined;
}) {
  const store = usePanelWorkspace();

  const meta: [string, ReactNode][] = [
    [t('evidence.created'), formatDateTime(evidence.createdAt)],
    [t('evidence.size'), formatBytes(evidence.sizeBytes)],
  ];
  if (evidence.agentId !== null) meta.push([t('evidence.agent'), evidence.agentId]);
  meta.push([
    t('evidence.path'),
    <span key="path" className="font-mono text-xs break-all" lang="en">
      {evidence.relativePath}
    </span>,
  ]);
  meta.push([
    t('evidence.sha256'),
    <span key="sha" className="font-mono text-xs break-all" lang="en">
      {evidence.sha256}
    </span>,
  ]);

  return (
    <article
      data-testid="evidence-detail"
      data-evidence={evidence.id}
      data-type={evidence.type}
      className="flex min-w-0 flex-col gap-3"
    >
      <header className="flex flex-col gap-1.5">
        <h4 className="text-sm font-semibold break-words text-fg">{evidence.title}</h4>
        <div className="flex flex-wrap items-center gap-1.5">
          <Badge>{t(`evidence.type.${evidence.type}`)}</Badge>
          {evidence.sensitive ? (
            <Badge tone="warning">{t('evidence.sensitive.badge')}</Badge>
          ) : null}
          {evidence.missing ? <Badge>{t('evidence.goneBadge')}</Badge> : null}
        </div>
      </header>

      <div className="flex flex-wrap items-center gap-1.5">
        {evidence.stepId !== null ? (
          <Button
            size="sm"
            icon={<ListTree className="size-3.5" aria-hidden="true" />}
            data-testid="evidence-open-step"
            onClick={() =>
              showRunPanel(store, 'execution_timeline', evidence.runId, {
                stepId: evidence.stepId!,
              })
            }
          >
            {step
              ? t('evidence.stepNamed', { n: step.index + 1, title: step.title })
              : t('evidence.relatedStep')}
          </Button>
        ) : null}
        {evidence.caseId !== null ? (
          <Button
            size="sm"
            icon={<Table2 className="size-3.5" aria-hidden="true" />}
            onClick={() =>
              showRunPanel(store, 'test_matrix', evidence.runId, { caseId: evidence.caseId! })
            }
          >
            {caseTitle ? t('evidence.caseNamed', { title: caseTitle }) : t('evidence.relatedCase')}
          </Button>
        ) : null}
        {evidence.type === 'http_exchange' ? (
          <Button
            size="sm"
            icon={<ArrowLeftRight className="size-3.5" aria-hidden="true" />}
            onClick={() =>
              showRunPanel(store, 'api_inspector', evidence.runId, { evidenceId: evidence.id })
            }
          >
            {t('evidence.openInApi')}
          </Button>
        ) : null}
        {evidence.missing ? null : (
          <a
            href={evidenceContentUrl(evidence.id, { download: true })}
            download
            data-testid="evidence-download"
            aria-label={t('evidence.downloadNamed', { title: evidence.title })}
            className={buttonClass('secondary', 'sm')}
          >
            <Download className="size-3.5" aria-hidden="true" />
            {t('evidence.download')}
          </a>
        )}
      </div>

      <EvidenceBody evidence={evidence} />

      <dl className="flex flex-col gap-1 border-t border-line-subtle pt-3">
        {meta.map(([label, value]) => (
          <div key={label} className="flex flex-wrap items-baseline gap-x-2">
            <dt className="text-xs text-fg-secondary">{label}:</dt>
            <dd className="min-w-0 text-sm break-words text-fg-body">{value}</dd>
          </div>
        ))}
      </dl>
    </article>
  );
}

/* ---- The panel ---- */

const NO_EVIDENCE: Evidence[] = [];
const NO_STEPS: RunStep[] = [];

function Viewer({ target }: { target: WorkspacePanelProps['panel']['target'] }) {
  const targetEvidenceId = target.evidenceId ?? null;
  const [selectedId, setSelectedId] = useState<string | null>(targetEvidenceId);
  const [type, setType] = useState<TypeFilter>(ALL);
  // The panel was pointed at another piece of evidence (a link from an assertion): follow it.
  const [seenTarget, setSeenTarget] = useState(targetEvidenceId);
  if (seenTarget !== targetEvidenceId) {
    setSeenTarget(targetEvidenceId);
    setSelectedId(targetEvidenceId);
    setType(ALL);
  }

  // Without a run on the panel, the evidence itself names its run.
  const lone = useEvidence(target.runId === undefined ? targetEvidenceId : null);
  const runId = target.runId ?? lone.data?.runId ?? null;
  const list = useRunEvidence(runId, {
    ...(target.caseId === undefined ? {} : { caseId: target.caseId }),
    ...(target.stepId === undefined ? {} : { stepId: target.stepId }),
  });
  const steps = useRunSteps(runId);
  const run = useTestRun(runId);
  // The selected piece when the list does not hold it (another test or step than the scope).
  const listed = list.data?.find((item) => item.id === selectedId);
  const outside = useEvidence(
    selectedId !== null && list.data !== undefined && listed === undefined ? selectedId : null,
  );

  const stepItems = steps.data ?? NO_STEPS;
  const stepById = useMemo(() => new Map(stepItems.map((step) => [step.id, step])), [stepItems]);
  const detail = useRef<HTMLDivElement>(null);

  if (runId === null) {
    if (lone.isError) return <PanelError error={lone.error} onRetry={() => void lone.refetch()} />;
    return <PanelLoading />;
  }
  if (list.data === undefined) {
    if (list.isError) return <PanelError error={list.error} onRetry={() => void list.refetch()} />;
    return <PanelLoading />;
  }

  const items = list.data ?? NO_EVIDENCE;
  const present = [...new Set(items.map((item) => item.type))];
  const typeOptions: SelectOption<TypeFilter>[] = [
    { value: ALL, label: t('evidence.allTypes') },
    ...present.map((value) => ({ value, label: t(`evidence.type.${value}`) })),
  ];
  const activeType = type !== ALL && !present.includes(type) ? ALL : type;
  const visible = activeType === ALL ? items : items.filter((item) => item.type === activeType);
  const selected = listed ?? (outside.data?.runId === runId ? outside.data : undefined);
  const caseTitle = (caseId: string | null) =>
    run.data?.cases.find((testCase) => testCase.id === caseId)?.title;

  function select(id: string) {
    setSelectedId(id);
    // In a narrow panel the detail is below the list.
    requestAnimationFrame(() => detail.current?.scrollIntoView?.({ block: 'nearest' }));
  }

  return (
    <div className="@container min-w-0 p-4" data-testid="evidence-viewer">
      <div className="grid min-w-0 grid-cols-1 gap-4 @3xl:grid-cols-[18rem_minmax(0,1fr)]">
        <div className="flex min-w-0 flex-col gap-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-xs font-medium text-fg-secondary">
              {t('evidence.title')}{' '}
              <span className="font-mono text-fg-muted">{visible.length}</span>
            </span>
            {present.length > 1 ? (
              <Select<TypeFilter>
                value={activeType}
                onValueChange={setType}
                options={typeOptions}
                aria-label={t('evidence.filterType')}
                data-testid="evidence-type-filter"
              />
            ) : null}
          </div>
          {items.length === 0 ? (
            <Muted>{t('evidence.empty')}</Muted>
          ) : (
            <ul
              aria-label={t('evidence.label')}
              data-testid="evidence-list"
              className="flex max-h-72 min-w-0 flex-col overflow-y-auto rounded-sm border border-line @3xl:max-h-none"
            >
              {visible.map((item) => {
                const step = item.stepId === null ? undefined : stepById.get(item.stepId);
                const current = item.id === selectedId;
                return (
                  <li key={item.id} className="border-b border-line-subtle last:border-b-0">
                    <button
                      type="button"
                      aria-current={current ? 'true' : undefined}
                      data-evidence={item.id}
                      data-type={item.type}
                      onClick={() => select(item.id)}
                      className={cx(
                        'flex w-full min-w-0 flex-col gap-1 px-3 py-2 text-left transition-colors motion-fast hover:bg-hover focus-visible:-outline-offset-2',
                        current ? 'bg-raised' : 'bg-panel',
                      )}
                    >
                      <span className="flex min-w-0 flex-wrap items-center gap-1.5">
                        <Badge>{t(`evidence.type.${item.type}`)}</Badge>
                        {item.sensitive ? (
                          <Badge tone="warning">{t('evidence.sensitive.badge')}</Badge>
                        ) : null}
                        {item.missing ? <Badge>{t('evidence.goneBadge')}</Badge> : null}
                      </span>
                      <span className="min-w-0 text-sm break-words text-fg">{item.title}</span>
                      <span className="text-xs text-fg-muted">
                        {[
                          step ? t('evidence.stepNumber', { n: step.index + 1 }) : null,
                          timeOf(item.createdAt),
                          formatBytes(item.sizeBytes),
                        ]
                          .filter((part) => part !== null)
                          .join(' · ')}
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
            <Detail
              key={selected.id}
              evidence={selected}
              step={selected.stepId === null ? undefined : stepById.get(selected.stepId)}
              caseTitle={caseTitle(selected.caseId)}
            />
          ) : selectedId === null ? (
            items.length === 0 ? null : (
              <Muted>{t('evidence.selectHint')}</Muted>
            )
          ) : outside.isError || outside.data !== undefined ? (
            <p className="text-sm text-fg-secondary" role="alert" data-testid="evidence-not-found">
              {t('evidence.notFound')}
            </p>
          ) : (
            <ContentLoading />
          )}
        </div>
      </div>
    </div>
  );
}

/**
 * `evidence_viewer` panel. Target: `runId` (optionally narrowed by `caseId` / `stepId`) and/or
 * `evidenceId` (the piece to open on).
 *
 * The evidence of a run and one piece of it at a time. Every preview is drawn as data: an
 * image by the browser, everything else as text or as rows of a table; nothing is rendered as
 * a document. Sensitive evidence stays closed until asked for, and a file that retention
 * removed says so instead of failing.
 */
export default function EvidenceViewerPanel({ panel }: WorkspacePanelProps) {
  const { runId, evidenceId } = panel.target;
  if (runId === undefined && evidenceId === undefined) {
    return <PanelMessage title={t('evidence.noTarget')} />;
  }
  return <Viewer key={runId ?? `evidence:${evidenceId}`} target={panel.target} />;
}
