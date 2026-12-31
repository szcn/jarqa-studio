/**
 * K-396: one environment cause behind several tests that were not run is said once at the top of
 * the report, in the report model and in the exported file alike; the tests stay, closed.
 */
import { describe, expect, it } from 'vitest';
import { RunReport } from '@studio/contracts';
import { REPORT_CSP } from '../src/reports/html.ts';
import { CASE } from './execution-fakes.ts';
import { get, start, world } from './faz6-helpers.ts';
import type { World } from './faz6-helpers.ts';

const SENTENCE =
  'Tarayıcı başlatılamadı (Chromium: "No usable sandbox"); sayfa açılamadı, giriş yapılamadı.';
const LINE = (n: number) => `Test tarayıcısı açılmadı. Ortam sorunu; ${n} senaryo koşulmadı.`;

interface Item {
  title: string;
  outcome: 'passed' | 'blocked';
  reason?: string;
  actual?: string;
  platform?: 'web' | 'api';
}

const blockedByBrowser = (count: number): Item[] =>
  Array.from({ length: count }, (_, index) => ({
    title: `Senaryo ${index + 1}`,
    outcome: 'blocked' as const,
    // As agents leave it: some in the reason, some in the actual result.
    ...(index % 2 === 0 ? { reason: SENTENCE } : { reason: 'Koşulamadı.', actual: SENTENCE }),
    platform: 'web' as const,
  }));

async function runOf(w: World, items: readonly Item[]): Promise<string> {
  const caller = w.caller();
  const run = await start(w, caller, { title: 'Giriş senaryoları' });
  for (const item of items) {
    await w.tools.beginCase(run.id, { ...CASE, title: item.title }, caller);
    await w.tools.endCase(
      run.id,
      {
        outcome: item.outcome,
        reason: item.reason ?? 'ölçüldü',
        report: {
          ...(item.platform ? { platform: item.platform } : {}),
          ...(item.actual ? { actual: item.actual } : {}),
        },
      },
      caller,
    );
  }
  await w.tools.finish(run.id, { summary: '', verdict: 'partial' }, caller);
  return run.id;
}
const skillWorld = () => world({ config: { guards: 'off' } });
const reportOf = async (w: World, runId: string) =>
  RunReport.parse((await get(w, `/api/test-runs/${runId}/report`)).json());
const htmlOf = async (w: World, runId: string) =>
  (await get(w, `/api/test-runs/${runId}/report.html`)).body;
const count = (text: string, part: string) => text.split(part).length - 1;
const groupsOf = (html: string) =>
  [...html.matchAll(/<details class="grp" data-platform="([^"]*)"([^>]*)>/g)].map((m) => [
    m[1],
    m[2],
  ]);

describe('K-396: the report says an environment cause once', () => {
  it('twelve tests the browser kept from running: one line, the same counts, the tests closed', async () => {
    const w = await skillWorld();
    const runId = await runOf(w, blockedByBrowser(12));
    const report = await reportOf(w, runId);
    expect(report.environmentIssue).toEqual({
      code: 'browser_unavailable',
      caseIds: report.cases.map((item) => item.id),
      text: LINE(12),
    });
    // Nothing is hidden and nothing is counted differently.
    expect(report.cases).toHaveLength(12);
    expect(report.counts).toMatchObject({ total: 12, blocked: 12 });
    expect(report.verdict.overall).toBe('blocked');

    // The JSON export carries the same record.
    const exported = RunReport.parse((await get(w, `/api/test-runs/${runId}/report.json`)).json());
    expect(exported.environmentIssue).toEqual(report.environmentIssue);

    const html = await htmlOf(w, runId);
    expect(count(html, LINE(12))).toBe(1);
    expect(count(html, 'data-environment-issue="browser_unavailable"')).toBe(1);
    // Below the brand header, above the overview box.
    const at = html.indexOf('<p class="ortam" data-environment-issue="browser_unavailable">');
    expect(at).toBeGreaterThan(html.indexOf('<header class="marka"'));
    expect(at).toBeLessThan(html.indexOf('class="kart hero"'));
    // Its only group is made of those tests: it starts closed, and so does every test.
    expect(groupsOf(html)).toEqual([['web', '']]);
    expect(count(html, '<details class="case"')).toBe(12);
    expect(html).not.toMatch(/<details class="case"[^>]* open/);
    // "Hepsini aç" opens that group as well as its tests; still no script.
    expect(html).toContain(
      ':is(#ac):checked~main .grp::details-content{content-visibility:visible}',
    );
    expect(html).not.toContain('<script');
    expect(html).toContain(`content="${REPORT_CSP}"`);
    expect(REPORT_CSP).toBe("default-src 'none'; img-src data:; style-src 'unsafe-inline'");
  });

  it('a group that also holds a test that ran stays open; the line counts only the affected', async () => {
    const w = await skillWorld();
    const runId = await runOf(w, [
      { title: 'Sağlık ucu', outcome: 'passed', platform: 'web' },
      ...blockedByBrowser(2),
    ]);
    const report = await reportOf(w, runId);
    expect(report.environmentIssue?.text).toBe(LINE(2));
    expect(report.environmentIssue?.caseIds).toEqual(report.cases.slice(1).map((item) => item.id));
    const html = await htmlOf(w, runId);
    expect(count(html, LINE(2))).toBe(1);
    expect(groupsOf(html)).toEqual([['web', ' open']]);
    expect(html).not.toMatch(/<details class="case"[^>]* open/);
  });

  it('one such test, or another reason, leaves the report as it was', async () => {
    const w = await skillWorld();
    const runId = await runOf(w, [
      ...blockedByBrowser(1),
      { title: 'Stok ucu', outcome: 'blocked', reason: 'Servis kapalı.', platform: 'web' },
      { title: 'Fiyat ucu', outcome: 'blocked', reason: 'Servis kapalı.', platform: 'web' },
    ]);
    expect((await reportOf(w, runId)).environmentIssue).toBeNull();
    const html = await htmlOf(w, runId);
    expect(html).not.toContain('data-environment-issue');
    expect(html).not.toContain('Ortam sorunu');
    expect(groupsOf(html)).toEqual([['web', ' open']]);
  });

  it('a report stored before the field reads as "no issue"', () => {
    expect(RunReport.shape.environmentIssue.parse(undefined)).toBeNull();
  });
});
