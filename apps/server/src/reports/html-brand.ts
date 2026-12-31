/**
 * The thin header at the very top of the exported report: the JARQA mark on the left, the
 * organisation's logo (`STUDIO_BRAND_LOGO`, `brand.ts`) on the right. Both are `data:` pictures
 * inside the file, which the report's policy (`img-src data:`) already allows: nothing is
 * requested. Without an organisation logo the right side stays empty. The report screen draws
 * the same header (`ReportBrandHeader.tsx` in the web application).
 */
import type { BrandOrganisation } from '@studio/contracts';
import { esc } from './html-escape.ts';
import { T } from './strings.ts';

export type ReportBrand = BrandOrganisation;

/** The JARQA mark (PNG, 192 px): the same picture as the MCP report's (`apps/mcp/src/logo.ts`). */
export const JARQA_LOGO_DATA_URI =
  'data:image/png;base64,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';

/** Only what the loader makes is written into the file; anything else is left out. */
const LOGO = /^data:image\/(?:png|svg\+xml);base64,[A-Za-z0-9+/]+={0,2}$/;

export const BRAND_CSS = `
.marka{display:flex;align-items:center;justify-content:space-between;gap:16px;min-height:52px;padding:12px 0;border-bottom:1px solid var(--line)}
.marka .jarqa{display:inline-flex;flex:none;align-items:center;gap:8px;font-size:14px;color:var(--mut);white-space:nowrap}
.marka .jarqa strong{color:var(--ink);font-weight:600;letter-spacing:.025em}
.marka .jarqa img{flex:none;width:20px;height:20px}
.marka .kurum{flex:0 1 auto;width:auto;height:28px;max-width:50%;border-radius:4px;object-fit:contain;object-position:right center}
@media print{.marka{break-after:avoid;break-inside:avoid}}
`;

export function brandHeaderHtml(brand: ReportBrand | null): string {
  const organisation =
    brand !== null && LOGO.test(brand.logo)
      ? `<img class="kurum" alt="${esc(brand.name ?? T.organisationLogo)}" src="${brand.logo}">`
      : '';
  // The mark is decoration here: the name is written beside it.
  return `<header class="marka"><span class="jarqa"><img alt="" src="${JARQA_LOGO_DATA_URI}" width="20" height="20"><span><strong>JARQA</strong> Studio</span></span>${organisation}</header>`;
}
