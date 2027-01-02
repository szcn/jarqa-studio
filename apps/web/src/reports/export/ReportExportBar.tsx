/**
 * FAZ 6 R3 — dışa aktarım çubuğu. DIŞA AÇIK (koordinatör rapor sayfasına yerleştirir):
 *
 *   <ReportExportBar report={report} />
 *
 *   report: Pick<RunReport, 'run' | 'technical' | 'evidence' | 'limits' | 'truncated'>
 *           (`GET /api/test-runs/:id/report` yanıtının kendisi verilebilir)
 *
 * `ReportEvidenceProvider` içinde durursa dışa aktarılmayan kanıtların adları çekmeceyi açan
 * bağlantı olur; dışında düz bağlantıdır (koşu ekranı).
 *
 * ÖNİZLEME KARARI — sayfaya gömülü önizleme YOK, yalnız indirme (+ koşula bağlı "yeni sekmede aç"):
 *  - `<iframe src>`: sunucu her yanıtta `X-Frame-Options: DENY` gönderir; çerçeve boş kalır.
 *  - `<iframe srcdoc>`: dosyanın uygulamanın belleğine okunup uygulama belgesine yazılması
 *    gerekir; srcdoc belgesi raporun kendi sıkı politikasını (`default-src 'none'; sandbox`)
 *    değil UYGULAMANIN politikasını devralır (satır içi `<style>` engellenir, rapor bozuk
 *    görünür) ve güvenlik tek bir `sandbox` özniteliğine kalır.
 *  - İndirme bağlantısı güvenilmeyen HTML'i uygulamanın kökenine hiç sokmaz. "Yeni sekmede aç"
 *    yalnız sunucu yanıtı betiği yasaklayıp belgeyi kum havuzuna aldığını BAŞLIKLA söylüyorsa
 *    (`isScriptlessPolicy`) gösterilir; `rel="noopener noreferrer"` ile açılır.
 *
 * Sayılar: kip başına toplam sunucunundur (`RunReport.export.counts`); adlar, sunucunun verdiği
 * `ReportEvidence.export` kipinin altında listelenir. Arayüz hiçbir kanıtın kipine kendisi
 * karar vermez (`api/reportExport.ts`).
 */
import type { EvidenceExportMode, ReportEvidence, RunReport } from '@studio/contracts';
import { Download, ExternalLink, FileCode2, FileJson, ShieldAlert } from 'lucide-react';
import {
  evidenceByExportMode,
  OMITTED_MODES,
  REPORT_EXPORT_FORMATS,
  reportExportUrl,
  useReportExportInfo,
  type ReportExportFormat,
} from '../../api/reportExport';
import { Badge, buttonClass } from '../../ds';
import { t } from '../../i18n';
import { formatBytes } from '../../workspace/panels/evidence/shared';
import { ReportEvidenceLink } from '../evidence/ReportEvidenceLink';

export interface ReportExportBarProps {
  report: Pick<RunReport, 'run' | 'technical' | 'evidence' | 'limits' | 'truncated'> &
    Partial<Pick<RunReport, 'export'>>;
}

const MODES = [
  'embedded',
  'referenced',
  ...OMITTED_MODES,
] as const satisfies readonly EvidenceExportMode[];

const ICON = { json: FileJson, html: FileCode2 } as const;

function ExportFile({ runId, format }: { runId: string; format: ReportExportFormat }) {
  const info = useReportExportInfo(runId, format);
  const Icon = ICON[format];
  const size =
    info.data === undefined
      ? info.isError
        ? t('report.export.sizeUnknown')
        : t('report.export.sizeLoading')
      : info.data.sizeBytes === null
        ? t('report.export.sizeUnknown')
        : t('report.export.size', { size: formatBytes(info.data.sizeBytes) });
  return (
    <li
      className="flex min-w-0 flex-1 basis-56 flex-col gap-2 rounded-sm border border-line bg-panel p-3"
      data-testid={`report-export-${format}`}
    >
      <div className="flex min-w-0 items-center gap-2">
        <Icon className="size-4 shrink-0 text-fg-secondary" aria-hidden="true" />
        <span className="min-w-0 text-sm text-fg-body">{t(`report.export.${format}Hint`)}</span>
      </div>
      <p
        className="font-mono text-xs text-fg-secondary"
        role="status"
        data-testid={`report-export-${format}-size`}
      >
        {size}
      </p>
      <div className="flex flex-wrap items-center gap-2">
        {/* Same origin; the server names the file (`Content-Disposition: attachment`). */}
        <a
          href={reportExportUrl(runId, format, { download: true })}
          download
          className={buttonClass('secondary', 'sm')}
          data-testid={`report-export-${format}-download`}
        >
          <Download className="size-3.5" aria-hidden="true" />
          {t(`report.export.${format}`)}
        </a>
        {format === 'html' && info.data?.scriptless === true ? (
          <a
            href={reportExportUrl(runId, 'html')}
            target="_blank"
            rel="noopener noreferrer"
            className={buttonClass('ghost', 'sm')}
            title={t('report.export.openHtmlNote')}
            data-testid="report-export-html-open"
          >
            <ExternalLink className="size-3.5" aria-hidden="true" />
            {t('report.export.openHtml')}
          </a>
        ) : null}
      </div>
    </li>
  );
}

function OmittedList({ runId, items }: { runId: string; items: readonly ReportEvidence[] }) {
  return (
    <ul className="flex flex-col gap-1" aria-label={t('report.export.omittedList')}>
      {items.map((item) => (
        <li
          key={item.id}
          className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5 text-sm"
          data-testid="report-export-omitted-item"
          data-evidence-id={item.id}
          data-export={item.export}
        >
          <ReportEvidenceLink evidenceId={item.id} runId={runId} fallback={item}>
            {item.title}
          </ReportEvidenceLink>
          <span className="text-xs text-fg-secondary">
            {t(`evidence.type.${item.type}`)} · {formatBytes(item.sizeBytes)} ·{' '}
            {t(`report.export.modeShort.${item.export}`)}
          </span>
        </li>
      ))}
    </ul>
  );
}

export function ReportExportBar({ report }: ReportExportBarProps) {
  const runId = report.run.id;
  const groups = evidenceByExportMode(report.evidence);
  const omitted = OMITTED_MODES.flatMap((mode) => groups[mode]);
  // The totals are the server's (`RunReport.export.counts`); the grouping only feeds the list
  // of names below, and stands in for the totals of a report that predates the field.
  const count = (mode: EvidenceExportMode) => report.export?.counts[mode] ?? groups[mode].length;
  return (
    <section
      aria-labelledby="report-export-title"
      data-testid="report-export"
      data-run-id={runId}
      className="flex min-w-0 flex-col gap-3 rounded-md border border-line bg-panel p-4"
    >
      <header className="flex flex-col gap-1">
        <h2 id="report-export-title" className="text-base font-semibold text-fg">
          {t('report.export.title')}
        </h2>
        <p className="text-sm text-pretty text-fg-secondary">{t('report.export.lead')}</p>
      </header>

      {report.technical.final ? null : (
        <p role="status" className="text-sm text-fg-body" data-testid="report-export-not-final">
          {t('report.export.notFinal')}
        </p>
      )}

      <ul className="flex flex-wrap gap-3">
        {REPORT_EXPORT_FORMATS.map((format) => (
          <ExportFile key={format} runId={runId} format={format} />
        ))}
      </ul>
      <p className="text-xs text-pretty text-fg-muted" data-testid="report-export-no-preview">
        {t('report.export.noPreview')}
      </p>

      <div
        role="note"
        data-testid="report-export-warning"
        className="flex min-w-0 items-start gap-2 rounded-sm border border-line bg-sunken px-3 py-2.5"
      >
        <ShieldAlert className="mt-0.5 size-4 shrink-0 text-fg-secondary" aria-hidden="true" />
        <div className="flex min-w-0 flex-col gap-1">
          <p className="text-sm font-medium text-fg">{t('report.export.warningTitle')}</p>
          <p className="text-sm text-pretty text-fg-body">{t('report.export.warning')}</p>
        </div>
      </div>

      <div className="flex min-w-0 flex-col gap-2" data-testid="report-export-evidence">
        <h3 className="text-sm font-semibold text-fg">{t('report.export.evidenceTitle')}</h3>
        {report.evidence.length === 0 ? (
          <p className="text-sm text-fg-secondary" data-testid="report-export-evidence-none">
            {t('report.export.evidenceNone')}
          </p>
        ) : (
          <>
            <dl className="flex flex-col gap-1">
              {MODES.map((mode) => (
                <div
                  key={mode}
                  className="flex flex-wrap items-baseline gap-x-2"
                  data-testid={`report-export-mode-${mode}`}
                  data-count={count(mode)}
                >
                  <dt className="text-sm text-fg-body">{t(`report.export.mode.${mode}`)}:</dt>
                  <dd>
                    <Badge
                      tone={mode.startsWith('omitted') && count(mode) > 0 ? 'warning' : 'neutral'}
                      dot={false}
                    >
                      {t('report.export.count', { count: count(mode) })}
                    </Badge>
                  </dd>
                </div>
              ))}
            </dl>
            <p className="text-xs text-fg-muted">
              {t('report.export.limits', {
                each: formatBytes(report.limits.embedMaxBytes),
                total: formatBytes(report.limits.embedTotalMaxBytes),
              })}
            </p>
            {report.truncated.evidence ? (
              <p
                role="status"
                className="text-sm text-fg-body"
                data-testid="report-export-truncated"
              >
                {t('report.export.truncated')}
              </p>
            ) : null}
            {omitted.length === 0 ? (
              <p className="text-sm text-fg-secondary" data-testid="report-export-omitted-none">
                {t('report.export.omittedNone')}
              </p>
            ) : (
              <OmittedList runId={runId} items={omitted} />
            )}
          </>
        )}
      </div>
    </section>
  );
}
