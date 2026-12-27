/**
 * FAZ 6 R3 — rapordan kanıta tek akış. DIŞA AÇIK (koordinatör rapor sayfasına yerleştirir):
 *
 *   <ReportEvidenceProvider
 *     runId={report.run.id}
 *     evidence={report.evidence}        // ReportEvidence[] (rapor yanıtı)
 *     cases={report.cases}              // isteğe bağlı: çekmecede test adı
 *     steps={report.steps}              // isteğe bağlı: çekmecede adım adı
 *     actions={(target) => <…/>}        // isteğe bağlı: çekmece eylemleri (R4 "tekrar koş")
 *   >
 *     …rapor bölümleri…
 *     <ReportEvidenceLink evidenceId={id} />                 // ad = kanıtın başlığı
 *     <ReportEvidenceLink evidenceId={id} caseId={caseId}>metin</ReportEvidenceLink>
 *   </ReportEvidenceProvider>
 *
 *   target: ReportEvidenceTarget = { runId, evidenceId, caseId | null, stepId | null }
 *
 * Sağlayıcının içinde bağlantı bir düğmedir: tek tık, rapor sayfasından ayrılmadan çekmecede
 * önizleme açar (`ReportEvidenceDrawer`, sağlayıcı kendisi çizer). Sağlayıcının DIŞINDA
 * (`runId` verilmişse) aynı kimliklerle koşu ekranına giden bağlantıdır.
 *
 * Kimlikler (kabul 6): `caseId`/`stepId` kanıt KAYDINDAN gelir (`ReportEvidence`); kayıtta
 * yoksa (null) çağıranın verdiği kullanılır. Her bağlantı `data-evidence-id`, `data-case-id`,
 * `data-step-id` taşır; koşu ekranı bağlantısı aynı kimlikleri hem çalışma alanı hedefinde
 * (`evidence_viewer` paneli) hem adresin parçasında (`#evidence=…&case=…&step=…`) taşır.
 * Raporda kaydı olmayan kimlik bağlantı OLMAZ; "kayıt bulunamadı" yazılır.
 */
import type { ReportEvidence } from '@studio/contracts';
import { useCallback, useMemo, useState, type ReactNode } from 'react';
import { t } from '../../i18n';
import { cx } from '../../lib/cx';
import {
  ReportEvidenceContext,
  useReportEvidence,
  type CaseName,
  type ReportEvidenceContextValue,
  type StepName,
} from './context';
import { ReportEvidenceDrawer } from './ReportEvidenceDrawer';
import { evidenceLinkClass as linkClass, RunEvidenceLink } from './RunEvidenceLink';
import type { ReportEvidenceTarget } from './target';

export { RunEvidenceLink } from './RunEvidenceLink';
export type { ReportEvidenceTarget } from './target';

export interface ReportEvidenceProviderProps {
  runId: string;
  evidence: readonly ReportEvidence[];
  cases?: readonly CaseName[];
  steps?: readonly StepName[];
  actions?: (target: ReportEvidenceTarget) => ReactNode;
  children: ReactNode;
}

export function ReportEvidenceProvider({
  runId,
  evidence,
  cases,
  steps,
  actions,
  children,
}: ReportEvidenceProviderProps) {
  const [opened, setOpened] = useState<ReportEvidenceTarget | null>(null);
  // A preview belongs to one run's report.
  const current = opened !== null && opened.runId === runId ? opened : null;
  const byId = useMemo(() => new Map(evidence.map((item) => [item.id, item])), [evidence]);
  const caseById = useMemo(() => new Map((cases ?? []).map((item) => [item.id, item])), [cases]);
  const stepById = useMemo(() => new Map((steps ?? []).map((item) => [item.id, item])), [steps]);
  const close = useCallback(() => setOpened(null), []);
  const value = useMemo<ReportEvidenceContextValue>(
    () => ({
      runId,
      record: (id) => byId.get(id),
      caseOf: (id) => (id === null ? undefined : caseById.get(id)),
      stepOf: (id) => (id === null ? undefined : stepById.get(id)),
      current,
      open: setOpened,
      close,
      actions,
    }),
    [runId, byId, caseById, stepById, current, close, actions],
  );
  return (
    <ReportEvidenceContext.Provider value={value}>
      {children}
      <ReportEvidenceDrawer />
    </ReportEvidenceContext.Provider>
  );
}

export interface ReportEvidenceLinkProps {
  evidenceId: string;
  /** Used only when the evidence record itself names no test / step. */
  caseId?: string | null;
  stepId?: string | null;
  /** Outside a provider: the run of the report. Inside, the provider's run is used. */
  runId?: string;
  /** Outside a provider: the record, when the caller has it. */
  fallback?: ReportEvidence;
  /** Link text; the evidence title when absent. */
  children?: ReactNode;
  className?: string;
}

export function ReportEvidenceLink({
  evidenceId,
  caseId,
  stepId,
  runId,
  fallback,
  children,
  className,
}: ReportEvidenceLinkProps) {
  const context = useReportEvidence();
  const record = context?.record(evidenceId) ?? fallback;
  const run = context?.runId ?? runId;
  if (record === undefined || run === undefined) {
    return (
      <span
        className={cx('text-sm text-fg-secondary', className)}
        data-testid="report-evidence-unknown"
        data-evidence-id={evidenceId}
      >
        {record === undefined ? t('report.evidence.unknown', { id: evidenceId }) : record.title}
      </span>
    );
  }
  const target: ReportEvidenceTarget = {
    runId: run,
    evidenceId,
    caseId: record.caseId ?? caseId ?? null,
    stepId: record.stepId ?? stepId ?? null,
  };
  const text = children ?? record.title;
  if (context === null) {
    return (
      <RunEvidenceLink
        target={target}
        className={cx(linkClass, className)}
        label={t('report.evidence.openInRunNamed', { title: record.title })}
        testId="report-evidence-link"
      >
        {text}
      </RunEvidenceLink>
    );
  }
  return (
    <button
      type="button"
      className={cx(linkClass, className)}
      aria-label={t('report.evidence.preview', { title: record.title })}
      aria-haspopup="dialog"
      data-testid="report-evidence-link"
      data-evidence-id={target.evidenceId}
      data-case-id={target.caseId ?? ''}
      data-step-id={target.stepId ?? ''}
      data-missing={record.missing ? 'true' : undefined}
      data-sensitive={record.sensitive ? 'true' : undefined}
      onClick={() => context.open(target)}
    >
      {text}
    </button>
  );
}
