import type { BrandOrganisation } from '@studio/contracts';
import { t } from '../../i18n';
import { LogoMark, Wordmark } from '../../shell/Logo';

/**
 * The thin header at the very top of the report: JARQA on the left, the organisation's logo
 * (`STUDIO_BRAND_LOGO`) on the right. The exported file draws the same header
 * (`apps/server/src/reports/html-brand.ts`). Without an organisation logo the right side is empty.
 */
export function ReportBrandHeader({ organisation }: { organisation: BrandOrganisation | null }) {
  return (
    <div
      className="flex min-h-13 min-w-0 items-center justify-between gap-4 border-b border-line py-3"
      data-testid="report-brand"
    >
      <span className="flex shrink-0 items-center gap-2" data-testid="report-brand-jarqa">
        <LogoMark />
        <Wordmark />
      </span>
      {organisation !== null ? (
        <img
          src={organisation.logo}
          alt={organisation.name ?? t('report.brand.organisationLogo')}
          className="h-7 w-auto max-w-[50%] min-w-0 rounded-xs object-contain object-right"
          data-testid="report-brand-organisation"
        />
      ) : null}
    </div>
  );
}
