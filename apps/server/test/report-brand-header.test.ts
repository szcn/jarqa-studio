/**
 * The thin header at the top of the exported report: JARQA on the left, the organisation's logo
 * on the right, both as data: pictures inside the file. The report's policy is what it was.
 */
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { BrandResponse } from '@studio/contracts';
import type { Config } from '../src/config.ts';
import { isClassifiedRoute } from '../src/identity/ownership.ts';
import { brandHeaderHtml, JARQA_LOGO_DATA_URI } from '../src/reports/html-brand.ts';
import { renderReportHtml, REPORT_CSP } from '../src/reports/html.ts';
import { CASE } from './execution-fakes.ts';
import { get, start, world } from './faz6-helpers.ts';
import type { World } from './faz6-helpers.ts';
import { tempDir } from './helpers.ts';

const NAME = 'Örnek A.Ş.';
/** A real 1×1 PNG. */
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
);
const PNG_URI = `data:image/png;base64,${PNG.toString('base64')}`;
const SVG = Buffer.from(
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 24"><rect width="120" height="24" rx="4" fill="#246"/><circle cx="12" cy="12" r="6" fill="#fff"/></svg>',
);

function logoFile(name: string, bytes: Uint8Array): string {
  const file = path.join(tempDir('studio-brand-'), name);
  writeFileSync(file, bytes);
  return file;
}

async function finishedRun(w: World): Promise<string> {
  const caller = w.caller();
  const run = await start(w, caller);
  await w.tools.beginCase(run.id, { ...CASE, title: 'Arama' }, caller);
  await w.tools.endCase(run.id, { outcome: 'passed', reason: 'ölçüldü' }, caller);
  await w.tools.finish(run.id, { summary: '', verdict: 'passed' }, caller);
  return run.id;
}

const brandWorld = (config: Partial<Config> = {}) =>
  world({ config: { guards: 'off', ...config } });

const headerOf = (html: string): string => /<header class="marka">.*?<\/header>/s.exec(html)![0];
const count = (text: string, part: string): number => text.split(part).length - 1;

describe('the exported report: the header', () => {
  it('is the first thing in the file: JARQA on the left, the organisation on the right, both data: pictures', async () => {
    const w = await brandWorld({ brandLogo: logoFile('logo.png', PNG), brandName: NAME });
    const runId = await finishedRun(w);
    const page = await get(w, `/api/test-runs/${runId}/report.html`);
    expect(page.statusCode).toBe(200);
    const html = page.body;
    // Straight after `<main>`, before the report's own bar.
    expect(html).toMatch(/<main>\n<header class="marka">.*<\/header>\n<div class="ust">/);
    const header = headerOf(html);
    const pictures = [...header.matchAll(/<img\b[^>]*>/g)].map((match) => match[0]);
    expect(pictures).toEqual([
      `<img alt="" src="${JARQA_LOGO_DATA_URI}" width="20" height="20">`,
      `<img class="kurum" alt="${NAME}" src="${PNG_URI}">`,
    ]);
    expect(JARQA_LOGO_DATA_URI).toMatch(/^data:image\/png;base64,[A-Za-z0-9+/]+={0,2}$/);
    expect(header).toContain('<strong>JARQA</strong> Studio');
    // The header is there once, and so is each logo.
    expect(count(html, '<header')).toBe(1);
    expect(count(html, JARQA_LOGO_DATA_URI)).toBe(1);
    expect(count(html, PNG_URI)).toBe(1);

    // The download is the same file.
    const download = await get(w, `/api/test-runs/${runId}/report.html?download=1`);
    expect(download.headers['content-disposition']).toMatch(/^attachment; filename="jarqa-rapor-/);
    expect(headerOf(download.body)).toBe(header);
  });

  it('an SVG logo is embedded the same way', async () => {
    const w = await brandWorld({ brandLogo: logoFile('logo.svg', SVG) });
    const html = (await get(w, `/api/test-runs/${await finishedRun(w)}/report.html`)).body;
    // No name configured: a general text is read out.
    expect(headerOf(html)).toContain(
      `<img class="kurum" alt="Kurum logosu" src="data:image/svg+xml;base64,${SVG.toString('base64')}">`,
    );
  });

  it('without the setting the right side is empty; a refused file is the same', async () => {
    const plain = await brandWorld();
    const html = (await get(plain, `/api/test-runs/${await finishedRun(plain)}/report.html`)).body;
    const header = headerOf(html);
    expect(header).toBe(
      `<header class="marka"><span class="jarqa"><img alt="" src="${JARQA_LOGO_DATA_URI}" width="20" height="20"><span><strong>JARQA</strong> Studio</span></span></header>`,
    );
    expect(html).not.toContain('class="kurum"');

    const refused = await brandWorld({
      brandLogo: logoFile(
        'kotu.svg',
        Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script/></svg>'),
      ),
      brandName: NAME,
    });
    const other = (await get(refused, `/api/test-runs/${await finishedRun(refused)}/report.html`))
      .body;
    expect(headerOf(other)).toBe(header);
  });

  it('the name is text in an attribute, whatever it holds', () => {
    const header = brandHeaderHtml({ name: 'Örnek "A.Ş." <b onload=x()>&\'`', logo: PNG_URI });
    expect(header).toContain(
      'alt="Örnek &quot;A.Ş.&quot; &lt;b onload=x()&gt;&amp;&#39;&#96;" src="data:image/png;base64,',
    );
    expect(count(header, '<img')).toBe(2);
    expect(header).not.toMatch(/<b\b/);
    // A logo that is not the loader's data: picture is left out, not written.
    for (const logo of [
      'https://ornek.invalid/a.png',
      'data:text/html;base64,AAAA',
      `${PNG_URI}" onerror="x()`,
    ])
      expect(brandHeaderHtml({ name: NAME, logo })).toBe(brandHeaderHtml(null));
  });

  it('the policy is what it was, and the header brings no address and nothing that runs', async () => {
    expect(REPORT_CSP).toBe("default-src 'none'; img-src data:; style-src 'unsafe-inline'");
    const plain = await brandWorld();
    const branded = await brandWorld({ brandLogo: logoFile('logo.svg', SVG), brandName: NAME });
    const before = await get(plain, `/api/test-runs/${await finishedRun(plain)}/report.html`);
    const runId = await finishedRun(branded);
    const after = await get(branded, `/api/test-runs/${runId}/report.html`);
    for (const page of [before, after]) {
      expect(page.headers['content-security-policy']).toBe(`${REPORT_CSP}; sandbox`);
      expect(page.body).toContain(
        `<meta http-equiv="Content-Security-Policy" content="${REPORT_CSP}">`,
      );
    }
    for (const name of [
      'content-type',
      'x-content-type-options',
      'referrer-policy',
      'cache-control',
    ])
      expect(after.headers[name], name).toBe(before.headers[name]);

    // The same report with and without the logo: not one more address in the file.
    const report = (await branded.app.studio.reports.exported(runId))!;
    const without = renderReportHtml(report, new Map(), null);
    const withLogo = renderReportHtml(report, new Map(), branded.app.studio.brand.organisation);
    expect(branded.app.studio.brand.organisation).not.toBeNull();
    expect(withLogo.length).toBeGreaterThan(without.length);
    for (const part of ['http', '//', 'href', 'url(', '@import', '<script', '<link', '<svg'])
      expect(count(withLogo, part), part).toBe(count(without, part));
    const header = headerOf(withLogo);
    expect(header).not.toMatch(/https?:|\bhref\b|\son\w+\s*=|<script|url\(/i);
    for (const [tag] of header.matchAll(/<[a-z][^>]*>/g))
      expect(tag).not.toMatch(/\b(?:href|src|action|srcset)="(?!data:image\/)/);
    const css = [...withLogo.matchAll(/<style>([^<]*)<\/style>/g)].map((m) => m[1]).join('');
    expect(css).not.toMatch(/url\(|@import|expression\(/i);
  });
});

describe('GET /api/brand', () => {
  it('answers with the logo as a data: picture and never with the file path', async () => {
    const file = logoFile('logo.png', PNG);
    const w = await brandWorld({ brandLogo: file, brandName: NAME });
    const response = await get(w, '/api/brand');
    expect(response.statusCode).toBe(200);
    expect(BrandResponse.parse(response.json())).toEqual({
      organisation: { name: NAME, logo: PNG_URI },
    });
    expect(response.body).not.toContain(path.dirname(file));
    expect(response.body).not.toContain('logo.png');
    expect(isClassifiedRoute('GET /api/brand')).toBe(true);
  });

  it('answers with no organisation when nothing is configured', async () => {
    const w = await brandWorld();
    expect(BrandResponse.parse((await get(w, '/api/brand')).json())).toEqual({
      organisation: null,
    });
  });
});
