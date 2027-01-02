import type {
  ReportCase,
  ReportExchange,
  ReportVerdict as ReportVerdictValue,
  WorkspacePanel,
  WorkspacePanelKind,
} from '@studio/contracts';
import { Link } from '@tanstack/react-router';
import { useState, type ReactNode } from 'react';
import { Badge, Button } from '../ds';
import { t } from '../i18n';
import { openRunPanel, seedRunPanels } from '../runs/workspace';
import { formatMs, prettyJson } from '../workspace/panels/evidence/shared';
import { runWorkspace } from '../workspace/store';
import { ReportEvidenceLink } from './evidence/ReportEvidenceLink';
import { PARTIAL_PASS } from '../runs/status';
import { CASE_CATEGORY, VERDICT } from './labels';
import { useReportLookup } from './lookup';
import { brandCase } from '../lib/brandCase';

export const reportLink = 'rounded-xs text-brand-text underline underline-offset-2';

/**
 * A link from the report into the run's workspace (`/runs/$runId`), with the panel of `kind`
 * already pointed at `target`: the evidence viewer on a file, the API inspector on an exchange,
 * the failure analysis on a test. The run screen's workspace is seeded for this run first, so
 * the run screen finds its panels as the link left them.
 */
export function RunPanelLink({
  runId,
  kind,
  target,
  children,
  label,
  testId,
}: {
  runId: string;
  kind: WorkspacePanelKind;
  target: Omit<WorkspacePanel['target'], 'runId'>;
  children: ReactNode;
  label?: string;
  testId?: string;
}) {
  return (
    <Link
      to="/runs/$runId"
      params={{ runId }}
      className={reportLink}
      aria-label={label}
      data-testid={testId}
      data-panel={kind}
      onClick={() => {
        seedRunPanels(runWorkspace, runId);
        openRunPanel(runWorkspace, kind, { runId, ...target });
      }}
    >
      {children}
    </Link>
  );
}

/**
 * One piece of evidence of the report, by its id. Every evidence reference of the report screen
 * goes through this one component, and the link itself is R3's `ReportEvidenceLink`: on the
 * report page (inside `ReportEvidenceProvider`) one click previews the file in the drawer
 * without leaving the report; outside a provider it is a link to the run screen's evidence
 * viewer with the same ids. A file that no longer exists is marked (the record remains); an id
 * the report has no record of is not a link and is named as unknown.
 */
export function EvidenceLink({ evidenceId }: { evidenceId: string }) {
  const lookup = useReportLookup();
  const record = lookup.evidence(evidenceId);
  if (record === undefined) {
    return (
      <span
        className="text-xs text-fg-muted"
        data-testid="report-evidence"
        data-evidence={evidenceId}
        data-known="false"
      >
        {t('report.evidence.unknown', { id: evidenceId })}
      </span>
    );
  }
  return (
    <span
      className="inline-flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-1"
      data-testid="report-evidence"
      data-evidence={evidenceId}
      data-type={record.type}
      data-missing={record.missing ? 'true' : 'false'}
    >
      <ReportEvidenceLink
        evidenceId={evidenceId}
        runId={lookup.runId}
        fallback={record}
        className="text-sm"
      />
      <span className="text-xs text-fg-muted">{t(`evidence.type.${record.type}`)}</span>
      {record.missing ? (
        <span data-testid="report-evidence-missing" className="inline-flex">
          <Badge tone="warning">{t('report.evidence.missing')}</Badge>
        </span>
      ) : null}
      {record.sensitive ? <Badge>{t('evidence.sensitive.badge')}</Badge> : null}
    </span>
  );
}

/** Evidence links in a wrapping list; says so when there is none. */
export function EvidenceList({
  evidenceIds,
  emptyText,
}: {
  evidenceIds: readonly string[];
  emptyText?: string;
}) {
  // An assertion and its step often name the same file: each file is listed once.
  const unique = [...new Set(evidenceIds)];
  if (unique.length === 0) {
    return (
      <span className="text-sm text-fg-muted" data-testid="report-evidence-none">
        {emptyText ?? t('report.evidence.none')}
      </span>
    );
  }
  return (
    <ul className="flex min-w-0 flex-col gap-1">
      {unique.map((id) => (
        <li key={id} className="min-w-0">
          <EvidenceLink evidenceId={id} />
        </li>
      ))}
    </ul>
  );
}

/** The class the server gave a test (`ReportCaseCategory`), worded by the app's one table. */
export function CategoryBadge({ category }: { category: ReportCase['category'] }) {
  const label = CASE_CATEGORY[category];
  return (
    <span data-testid="report-category" data-category={category} className="inline-flex">
      <Badge tone={label.tone}>{t(label.labelKey)}</Badge>
    </span>
  );
}

/**
 * The overall verdict (`ReportVerdict`) worded and toned by the app's one table. The report
 * and the run list both show it through this badge, so the two never word it differently.
 */
export function VerdictBadge({
  verdict,
  partialPass = false,
}: {
  verdict: ReportVerdictValue;
  /** K-390: the run is named "Kısmen geçti" (`isPartialPass`); the verdict itself stays. */
  partialPass?: boolean;
}) {
  const label = partialPass ? PARTIAL_PASS : VERDICT[verdict];
  return <Badge tone={label.tone}>{t(label.labelKey)}</Badge>;
}

/** A test named by its id: number and title, or the bare id when the report has no such test. */
export function CaseName({ caseId }: { caseId: string }) {
  const testCase = useReportLookup().case(caseId);
  if (testCase === undefined)
    return <span className="font-mono text-xs text-fg-muted">{caseId}</span>;
  return (
    <span className="min-w-0 break-words" data-case={caseId}>
      <span className="font-mono text-xs text-fg-muted">{testCase.index + 1} </span>
      {testCase.title}
    </span>
  );
}

function Body({ label, body, testId }: { label: string; body: string; testId: string }) {
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <span className="text-xs text-fg-secondary">{label}</span>
      <pre
        className="max-h-64 min-w-0 overflow-auto rounded-sm border border-line bg-sunken p-2.5 font-mono text-xs break-words whitespace-pre-wrap text-fg-body"
        tabIndex={0}
        aria-label={label}
        data-testid={testId}
      >
        {prettyJson(body) ?? body}
      </pre>
    </div>
  );
}

/**
 * One HTTP exchange as the report carries it: method, address, status and, when asked for, the
 * bodies. The server already masked them and cut them at the report's limit; nothing is read
 * from the evidence file here. An exchange the server could not read says why.
 */
export function Exchange({ exchange }: { exchange: ReportExchange }) {
  const [open, setOpen] = useState(false);
  const bodyId = `report-exchange-${exchange.evidenceId}`;
  const hasBody = exchange.requestBody !== null || exchange.responseBody !== null;
  const answered = exchange.status !== null;

  return (
    <li
      className="flex min-w-0 flex-col gap-1.5 border-b border-line-subtle py-2 last:border-b-0 last:pb-0"
      data-testid="report-exchange"
      data-evidence={exchange.evidenceId}
      data-unavailable={exchange.unavailable ?? 'false'}
    >
      <p className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-sm text-fg-body">
        <span className="min-w-0 break-words text-fg">{exchange.title}</span>
        {exchange.method !== null ? (
          <span className="font-mono text-xs text-fg">{exchange.method}</span>
        ) : null}
        {exchange.url !== null ? (
          <span className="min-w-0 font-mono text-xs break-all text-fg-secondary">
            {exchange.url}
          </span>
        ) : null}
        {exchange.status !== null ? (
          <span className="font-mono text-xs text-fg" data-testid="report-exchange-status">
            {t('report.api.status', { status: exchange.status })}
          </span>
        ) : null}
        {exchange.durationMs !== null ? (
          <span className="text-xs text-fg-muted">{formatMs(exchange.durationMs)}</span>
        ) : null}
      </p>
      {exchange.caseId !== null ? (
        <p className="text-xs text-fg-secondary">
          <CaseName caseId={exchange.caseId} />
        </p>
      ) : null}
      {exchange.unavailable !== null ? (
        <p className="text-sm text-fg-body" data-testid="report-exchange-unavailable">
          {t(`report.api.unavailable.${exchange.unavailable}`)}
        </p>
      ) : null}
      {exchange.failure !== null ? (
        <p className="text-sm break-words text-fg-body" data-testid="report-exchange-failure">
          {t('report.api.noResponse', { reason: exchange.failure })}
        </p>
      ) : null}
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <EvidenceLink evidenceId={exchange.evidenceId} />
        {hasBody ? (
          <Button
            size="sm"
            variant="ghost"
            aria-expanded={open}
            aria-controls={bodyId}
            onClick={() => setOpen(!open)}
            data-testid="report-exchange-toggle"
          >
            {t(open ? 'report.api.hideResponse' : 'report.api.showResponse')}
          </Button>
        ) : null}
      </div>
      {open && hasBody ? (
        <div id={bodyId} className="flex min-w-0 flex-col gap-1.5">
          <p className="text-xs text-fg-secondary">{t('report.api.maskedNote')}</p>
          {exchange.requestBody !== null && exchange.requestBody !== '' ? (
            <Body
              label={t('report.api.requestBody')}
              body={exchange.requestBody}
              testId="report-exchange-request"
            />
          ) : null}
          {exchange.responseBody !== null && exchange.responseBody !== '' ? (
            <Body
              label={t('report.api.responseBody')}
              body={exchange.responseBody}
              testId="report-exchange-body"
            />
          ) : answered ? (
            <p className="text-sm text-fg-muted">{t('report.api.noBody')}</p>
          ) : null}
          {exchange.bodyTruncated ? (
            <p className="text-xs text-fg-secondary" data-testid="report-exchange-truncated">
              {t('report.api.truncated')}
            </p>
          ) : null}
        </div>
      ) : null}
    </li>
  );
}

/** A labelled fact of a definition list; long values wrap inside their cell. */
export function Fact({
  label,
  children,
  testId,
  wide = false,
}: {
  label: string;
  children: ReactNode;
  testId?: string;
  wide?: boolean;
}) {
  return (
    <div
      className={
        wide ? 'flex min-w-0 flex-col gap-1 @md:col-span-2' : 'flex min-w-0 flex-col gap-1'
      }
      data-testid={testId}
    >
      <dt className="kicker">{brandCase(label)}</dt>
      <dd className="min-w-0 text-sm break-words text-fg-body">{children}</dd>
    </div>
  );
}
