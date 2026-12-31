/**
 * K-386: the reader's part of the exported report: bars per platform, filters without a script,
 * tests that open on what was done, what happened and what was expected.
 * K-387: the failure summary: one text, the same in the report, its JSON, its HTML; with the
 * report's address where Studio knows it.
 */
import { describe, expect, it } from 'vitest';
import { FAILURE_SUMMARY_MAX, RunReport } from '@studio/contracts';
import type { ReportCase } from '@studio/contracts';
import { loadConfig } from '../src/config.ts';
import type { CaseReportInput } from '../src/execution/engine-api.ts';
import { failureSummaryText } from '../src/reports/failure-summary.ts';
import { renderReportHtml } from '../src/reports/html.ts';
import { BASE_URL, CASE, PNG } from './execution-fakes.ts';
import { get, start, uiCase, world } from './faz6-helpers.ts';
import type { World } from './faz6-helpers.ts';

type Outcome = 'passed' | 'failed' | 'blocked' | 'skipped' | 'inconclusive';
interface Item {
  title: string;
  outcome: Outcome;
  reason?: string;
  expected?: string;
  report?: CaseReportInput;
}

/** One run of several platforms, types and results, as an agent would leave it (skill mode). */
const ITEMS: Item[] = [
  {
    title: 'Fiyat boşken uyarı',
    outcome: 'failed',
    reason: 'Uyarı görünmedi.',
    expected: 'Uyarı görünür. Form gönderilmez.',
    report: {
      platform: 'web',
      testType: 'functional',
      summary: 'Form uyarı vermeden kapanıyor.',
      actual: 'Form kapandı. `POST /urun` 201 döndü.',
      steps: ['Fiyatı boş bırak.', '`Kaydet` düğmesine bas.'],
    },
  },
  {
    title: 'Arama',
    outcome: 'passed',
    expected: 'Üç ürün gelir.',
    report: { platform: 'web', testType: 'event' },
  },
  {
    title: 'Tükenen ürün',
    outcome: 'inconclusive',
    reason: 'Kural yazılı değil.',
    expected: 'Beklenti yazılı değil.',
    report: { platform: 'ios', productQuestion: 'Satır silinsin mi, etiketle kalsın mı?' },
  },
  {
    title: 'Arka plandan dönüş',
    outcome: 'inconclusive',
    reason: 'Üç denemede iki farklı sonuç.',
    report: { platform: 'ios', testType: 'functional' },
  },
  {
    title: 'Ekran okuyucu',
    outcome: 'skipped',
    reason: 'Gerçek cihaz gerekir.',
    report: { platform: 'android', testType: 'design' },
  },
  {
    title: 'Stok ucu',
    outcome: 'blocked',
    reason: 'Servis kapalı.',
    report: { platform: 'api', testType: 'functional' },
  },
];

async function runOf(
  w: World,
  items: readonly Item[],
  title = 'Sepet testleri',
  verdict: 'passed' | 'failed' | 'partial' = 'failed',
): Promise<string> {
  const caller = w.caller();
  const run = await start(w, caller, { title });
  for (const item of items) {
    await w.tools.beginCase(
      run.id,
      { ...CASE, title: item.title, expected: item.expected ?? 'Beklenen olur.' },
      caller,
    );
    await w.tools.endCase(
      run.id,
      {
        outcome: item.outcome,
        reason: item.reason ?? 'ölçüldü',
        ...(item.report ? { report: item.report } : {}),
      },
      caller,
    );
  }
  await w.tools.finish(run.id, { summary: '', verdict }, caller);
  return run.id;
}
const skillWorld = (over: Parameters<typeof world>[0] = {}) =>
  world({ ...over, config: { guards: 'off', ...over.config } });
const reportOf = async (w: World, runId: string) =>
  RunReport.parse((await get(w, `/api/test-runs/${runId}/report`)).json());
const htmlOf = async (w: World, runId: string) =>
  (await get(w, `/api/test-runs/${runId}/report.html`)).body;
const unescape = (html: string) =>
  html
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&quot;', '"')
    .replaceAll('&#39;', "'")
    .replaceAll('&#96;', '`')
    .replaceAll('&amp;', '&');
/** The visible text of a piece of HTML. */
const text = (html: string) =>
  unescape(html.replace(/<style>[\s\S]*?<\/style>/g, '').replace(/<[^>]*>/g, ' '))
    .replace(/\s+/g, ' ')
    .trim();
const rowOf = (html: string, title: string): string => {
  const rows = html.split('<details class="case"').slice(1);
  return `<details class="case"${rows.find((row) => row.includes(`<strong>${title}</strong>`))!.split('\n</details>')[0]!}`;
};

describe('K-386: the exported file reads from the result to the detail', () => {
  it('bars per platform, facts, then the tests under their platform', async () => {
    const w = await skillWorld();
    const runId = await runOf(w, [
      ...ITEMS,
      {
        title: 'Sürüm',
        outcome: 'passed',
        report: { platform: 'android', appVersion: '4.2.1 (902)' },
      },
    ]);
    const html = await htmlOf(w, runId);
    const hero = html.slice(html.indexOf('class="kart hero"'), html.indexOf('class="suz"'));
    expect([...hero.matchAll(/role="img" aria-label="([^"]*)"/g)].map((m) => m[1])).toEqual([
      'Web: 1 geçti, 1 başarısız',
      'iOS: 1 ürüne sorulacak, 1 belirsiz',
      'Android: 1 geçti, 1 atlandı',
      'API: 1 engelli',
    ]);
    expect(text(hero)).toContain('Android 4.2.1 (902)');
    expect(text(hero)).toContain(`Ortam Mağaza ${BASE_URL}`);
    // The groups start closed and stand before the complete record, which starts closed too.
    const groups = [...html.matchAll(/<details class="grp" data-platform="([^"]*)"([^>]*)>/g)];
    expect(groups.map((m) => [m[1], m[2]])).toEqual([
      ['web', ''],
      ['ios', ''],
      ['android', ''],
      ['api', ''],
    ]);
    expect(html.indexOf('class="grp"')).toBeLessThan(html.indexOf('class="kart kayit"'));
    expect(html).toContain('<details class="kart kayit">');
  });

  it('a closed test says its name, result and one sentence; opened: done, actual, expected', async () => {
    const w = await skillWorld();
    const html = await htmlOf(w, await runOf(w, ITEMS));
    const failed = rowOf(html, 'Fiyat boşken uyarı');
    const [head, body] = failed.split('</summary>') as [string, string];
    expect(text(head)).toBe('Fiyat boşken uyarı Form uyarı vermeden kapanıyor. Başarısız');
    expect(text(body)).toMatch(
      /^Ne yapıldı Fiyatı boş bırak\. Kaydet düğmesine bas\. Gerçekleşen Form uyarı vermeden kapanıyor\. Form kapandı\. POST \/urun 201 döndü\. .*Beklenen Uyarı görünür\. Form gönderilmez\./,
    );
    // Names between backticks are shown as code; the text itself stays escaped.
    expect(body).toContain('<code>POST /urun</code>');

    const asked = rowOf(html, 'Tükenen ürün');
    expect(asked).toContain('data-result="inconclusive" data-status="question"');
    expect(text(asked)).toMatch(
      /Ürüne sorulacak Ürüne sorulacak Satır silinsin mi, etiketle kalsın mı\?/,
    );
    // Without a question the word is the one it always was.
    expect(text(rowOf(html, 'Arka plandan dönüş').split('</summary>')[0]!)).toMatch(/Belirsiz$/);
    expect(text(rowOf(html, 'Ekran okuyucu'))).toContain('Neden koşulmadı Gerçek cihaz gerekir.');
  });

  it('every filter value has its button, its input and its rule; a choice of one is not offered', async () => {
    const w = await skillWorld();
    const html = await htmlOf(w, await runOf(w, ITEMS));
    const css = /<style>([^<]*)<\/style>/.exec(html)![1]!;
    const main = html.indexOf('<main');
    const inputs = [
      ...html.matchAll(/<input class="f" type="radio" name="([spt])" id="([^"]+)"( checked)?/g),
    ];
    expect(inputs.map((m) => m[2])).toEqual(
      [
        's-hepsi',
        's-failed',
        's-question',
        's-passed',
        's-inconclusive',
        's-blocked',
        's-skipped',
        'p-hepsi',
        'p-web',
        'p-ios',
        'p-android',
        'p-api',
        't-hepsi',
        't-functional',
        't-event',
        't-design',
        't-_yok',
      ].sort((a, b) => inputs.findIndex((m) => m[2] === a) - inputs.findIndex((m) => m[2] === b)),
    );
    for (const [, name, id, checked] of inputs) {
      expect(html).toContain(`<label class="pil" for="${id}">`);
      expect(checked !== undefined, id).toBe(id!.endsWith('-hepsi'));
      // The inputs stand before <main>: a sibling selector reaches everything in it.
      expect(html.indexOf(`id="${id}"`)).toBeLessThan(main);
      if (id!.endsWith('-hepsi')) continue;
      const value = id!.slice(2);
      const rule = {
        s: `.case:not([data-status="${value}"])`,
        p: `.grp:not([data-platform="${value}"])`,
        t: `.case:not([data-type="${value}"])`,
      }[name as 's' | 'p' | 't'];
      expect(css, id).toContain(`#${id}:checked~main ${rule}{display:none}`);
    }
    // A combination without a test says so, a group without one is not left standing empty.
    expect(css).toContain('#s-failed:checked~#p-ios:checked~main .bos');
    expect(css).toMatch(/#s-failed:checked~main \.grp\[data-platform="ios"\]/);

    const plain = await htmlOf(
      w,
      await runOf(w, [{ title: 'Tek', outcome: 'passed' }], 'Tek testli koşu'),
    );
    expect(plain).not.toContain('type="radio"');
    expect(plain).not.toContain('class="pil"');
    // The only group is open: there is nothing to choose.
    expect(plain).toContain('<details class="grp" data-platform="_yok" open>');
  });

  it('gives the agent’s own result beside the server’s verdict', async () => {
    const w = await skillWorld();
    const html = await htmlOf(
      w,
      await runOf(w, [{ title: 'Tek', outcome: 'passed' }], 'Geçen koşu', 'passed'),
    );
    const head = html.slice(html.indexOf('<div class="kart hero">'), html.indexOf('class="bars'));
    // K-388: the agent called it passed and every test passed, so an unmeasured pass does not
    // lower the verdict; the reader is told below it that nothing was measured.
    expect(text(head)).toMatch(
      /^Geçen koşu Geçti · 1 testte ölçülmüş doğrulama yok; sonucu ajan verdi\./,
    );
    expect(text(head)).not.toContain('Belirsiz');
    const foot = text(html.slice(html.indexOf('<p class="dip">')));
    expect(foot).toContain('Koşunun sonucunu testi koşan ajan verdi');
    expect(foot).not.toContain('sonucu model yazmaz');
    // Read by people: the time of the report too.
    expect(foot).not.toMatch(/Rapor üretildi: \d{4}-\d\d-\d\dT/);
  });

  it('K-390 (item 12): a partial run with nothing failed is "Kısmen geçti" everywhere, with its real numbers', async () => {
    const w = await skillWorld();
    const both: Item[] = [
      { title: 'Android girişi', outcome: 'passed', report: { platform: 'android' } },
      {
        title: 'iPhone girişi',
        outcome: 'blocked',
        reason: 'Cihaz yok.',
        report: { platform: 'ios' },
      },
    ];
    const runId = await runOf(w, both, 'İki platform', 'partial');
    const report = await reportOf(w, runId);
    // A name only: the record and the verdict are what they were.
    expect(report.verdict).toMatchObject({
      overall: 'inconclusive',
      result: 'inconclusive',
      label: 'Kısmen geçti',
      source: 'agent',
      reasons: [
        { code: 'agent_partial_pass', message: '2 testten 1 tanesi geçti, 1 tanesi engellendi.' },
      ],
    });
    expect(report.counts).toMatchObject({ total: 2, passed: 1, blocked: 1, inconclusive: 0 });
    const html = await htmlOf(w, runId);
    const hero = html.indexOf('<div class="kart hero">');
    const head = html.slice(hero, html.indexOf('</p>', hero));
    expect(html).toContain(
      '<strong id="verdict" data-verdict="inconclusive">Kısmen geçti</strong>',
    );
    expect(text(head)).toBe(
      'İki platform Kısmen geçti · 2 testten 1 tanesi geçti, 1 tanesi engellendi.',
    );
    // No other name of the run's result in the file: neither beside the verdict nor in the record.
    expect(text(html)).not.toContain('Koşu kaydındaki sonuç');
    expect(text(html)).not.toContain('Ajan kararı: ');
    expect(text(html)).not.toContain('kalanı engelli');
    expect(text(html)).not.toContain('Sonuçsuz');
    expect(text(html.slice(html.indexOf('class="card verdict"')))).toMatch(
      /^[^<]*Test kararı Kısmen geçti/,
    );
    // The run list and the run itself say the same.
    const listed = (await get(w, '/api/test-runs'))
      .json()
      .items.find((item: { id: string }) => item.id === runId);
    expect(listed).toMatchObject({
      result: 'inconclusive',
      verdict: 'inconclusive',
      verdictLabel: 'Kısmen geçti',
      verdictReasonCode: 'agent_partial_pass',
      verdictReason: '2 testten 1 tanesi geçti, 1 tanesi engellendi.',
      partialPass: true,
    });
    expect((await get(w, `/api/test-runs/${runId}`)).json().run).toMatchObject({
      result: 'inconclusive',
      partialPass: true,
    });

    // A failed test: shown as before, with its recorded result line.
    const failing = await runOf(
      w,
      [...both, { title: 'Sepet', outcome: 'failed', reason: 'Boş kaldı.' }],
      'Biri kaldı',
      'partial',
    );
    const failed = await reportOf(w, failing);
    expect(failed.verdict).toMatchObject({ overall: 'failed', label: 'Başarısız' });
    expect(text(await htmlOf(w, failing))).toContain('Koşu kaydındaki sonuç: Belirsiz');
    expect((await get(w, `/api/test-runs/${failing}`)).json().run).not.toHaveProperty(
      'partialPass',
    );
    // No passed test: as before.
    const none = await reportOf(w, await runOf(w, [both[1]!], 'Hiçbiri geçmedi', 'partial'));
    expect(none.verdict).toMatchObject({ overall: 'blocked', label: 'Engelli' });
  });

  it('K-430: while the run goes, a test without a result is "Henüz bitmedi", not "Kapanmadı"', async () => {
    const w = await skillWorld();
    const caller = w.caller();
    const run = await start(w, caller, { title: 'Sepet testleri' });
    // Nothing recorded yet: the agent is at work, the run is not empty.
    const empty = text(await htmlOf(w, run.id));
    expect(empty).toContain('Henüz kaydedilen test yok; ajan çalışıyor.');

    const add = (title: string) =>
      w.tools.beginCase(run.id, { ...CASE, title, expected: 'Üç ürün gelir.' }, caller);
    await add('Arama');
    await w.tools.endCase(run.id, { outcome: 'passed', reason: 'ölçüldü' }, caller);
    await add('Sıralama');
    const live = await htmlOf(w, run.id);
    expect((await reportOf(w, run.id)).technical.final).toBe(false);
    expect(text(rowOf(live, 'Sıralama').split('</summary>')[0]!)).toMatch(/Henüz bitmedi$/);
    expect(text(rowOf(live, 'Arama').split('</summary>')[0]!)).toContain(' Geçti ');
    expect(text(live)).not.toContain('Kapanmadı');

    await w.tools.finish(run.id, { summary: '', verdict: 'partial' }, caller);
    const done = await htmlOf(w, run.id);
    expect((await reportOf(w, run.id)).technical.final).toBe(true);
    expect(text(done)).not.toContain('Henüz bitmedi');
  });

  it('what an agent writes is text, never markup, a selector or an address', async () => {
    const w = await skillWorld();
    const runId = await runOf(w, [
      {
        title: '<img src=x onerror=alert(1)>',
        outcome: 'failed',
        reason: '</details><script>alert(2)</script>',
        report: {
          platform: 'web',
          testType: 'a"]{}',
          summary: '`<b>kod</b>` ve </summary>',
          steps: ['</li><iframe src="https://x.example.test">'],
          actual: '" onclick="x',
        },
      },
      { title: 'Öteki', outcome: 'passed', report: { platform: 'ios', testType: 'olcum' } },
    ]);
    const html = await htmlOf(w, runId);
    expect(html).not.toMatch(/<script|<iframe|<img src=x|<b>/i);
    expect(html).toContain('<code>&lt;b&gt;kod&lt;/b&gt;</code>');
    // Not a type's slug: it makes no filter and no selector.
    expect(html).not.toContain('a"]{}');
    expect(html).toContain('id="t-olcum"');
    // Every address in the file is text: no tag points anywhere or listens to anything. What a
    // value holds is dropped first: an escaped `onclick=` inside a label is text as well.
    for (const [tag] of html.matchAll(/<[a-z][^>]*>/g)) {
      expect(tag).not.toMatch(/\b(?:href|src|action|srcset)="(?!data:image\/)/);
      expect(tag.replace(/"[^"]*"/g, '""')).not.toMatch(/\son\w+/i);
    }
  });

  it('a picture is in the file once, with its test; one that is left out says why', async () => {
    const w = await skillWorld();
    const caller = w.caller();
    const run = await start(w, caller);
    await w.tools.beginCase(run.id, { ...CASE, title: 'Görüntülü' }, caller);
    await w.tools.recordAgentStep!(
      run.id,
      {
        tool: 'playwright:browser_take_screenshot',
        title: 'ekran',
        kind: 'browser',
        status: 'succeeded',
        startedAt: new Date().toISOString(),
        finishedAt: new Date().toISOString(),
        images: [{ mediaType: 'image/png', data: PNG }],
      },
      null,
    );
    await w.tools.endCase(run.id, { outcome: 'passed', reason: 'ölçüldü' }, caller);
    await w.tools.finish(run.id, { summary: '', verdict: 'passed' }, caller);
    const html = await htmlOf(w, run.id);
    const data = `src="data:image/png;base64,${PNG.toString('base64')}"`;
    expect(html.split(data)).toHaveLength(2);
    const row = rowOf(html, 'Görüntülü');
    expect(row).toContain(data);
    // The tool's own title says nothing to the reader.
    expect(row).toContain('<figcaption>Ekran 1</figcaption>');
    expect(row).toMatch(
      /<input class="zoom" type="checkbox" id="g-[^"]+" aria-label="Görüntüyü büyüt: Ekran 1">/,
    );

    const report = (await w.app.studio.reports.exported(run.id))!;
    const hidden = renderReportHtml({
      ...report,
      evidence: report.evidence.map((e) => ({ ...e, export: 'omitted_sensitive' as const })),
    });
    expect(rowOf(hidden, 'Görüntülü')).toContain(
      '<div class="yok">hassas kanıt dışa aktarılmadı</div>',
    );
    expect(hidden).not.toContain('class="zoom"');
  });
});

describe('K-387: one failure summary', () => {
  const summaryIn = (html: string): string =>
    unescape(/<pre id="hata-ozeti">([^<]*)<\/pre>/.exec(html)![1]!);

  it('the report, its JSON and its HTML carry the same text; questions stand apart', async () => {
    const w = await skillWorld();
    const runId = await runOf(w, ITEMS);
    const { failureSummaryText: text, run } = await reportOf(w, runId);
    const json = (await get(w, `/api/test-runs/${runId}/report.json`)).json() as RunReport;
    expect(json.failureSummaryText).toBe(text);
    expect(summaryIn(await htmlOf(w, runId))).toBe(text);
    const lines = text!.split('\n');
    expect(lines.slice(0, 2)).toEqual(['Sepet testleri', `Ortam: Mağaza (${BASE_URL})`]);
    expect(lines[2]).toMatch(/^Tarih: /);
    expect(lines[3]).toBe(
      'Sonuç: 6 test · 1 geçti · 1 başarısız · 1 ürüne sorulacak · 1 belirsiz · 1 engelli · 1 atlandı',
    );
    expect(text!.slice(text!.indexOf('BAŞARISIZ'))).toBe(
      [
        'BAŞARISIZ TESTLER (1)',
        '',
        '1. [Web] Fiyat boşken uyarı',
        'Beklenen: Uyarı görünür. Form gönderilmez.',
        'Gerçekleşen: Form kapandı. `POST /urun` 201 döndü.',
        'Adımlar:',
        '  1. Fiyatı boş bırak.',
        '  2. `Kaydet` düğmesine bas.',
        '',
        'ÜRÜNE SORULACAK (1)',
        '',
        '1. [iOS] Tükenen ürün',
        'Soru: Satır silinsin mi, etiketle kalsın mı?',
        'Beklenen: Beklenti yazılı değil.',
        'Gerçekleşen: Kural yazılı değil.',
        '',
        `Rapor: http://127.0.0.1:${w.app.studio.config.port}/runs/${run.id}/report`,
      ].join('\n'),
    );
  });

  it('nothing failed: the text says so, the file has no summary to copy', async () => {
    const w = await skillWorld();
    const runId = await runOf(w, [
      { title: 'Geçen', outcome: 'passed' },
      { title: 'Atlanan', outcome: 'skipped', reason: 'Cihaz yok.' },
    ]);
    expect((await reportOf(w, runId)).failureSummaryText).toContain(
      'Başarısız ya da ürüne sorulacak test yok.',
    );
    expect(await htmlOf(w, runId)).not.toContain('id="hata-ozeti"');
  });

  it('a run of the guarded mode has one too, from what the record holds', async () => {
    const w = await world();
    const caller = w.caller();
    const run = await start(w, caller, { title: 'Korumalı' });
    w.browser.onAssert = () => ({ status: 'failed', actual: 'gizli', reason: 'görünmüyor' });
    await uiCase(w, run.id, caller, { title: 'Giriş' });
    await w.tools.finish(run.id, { summary: '' }, caller);
    const text = (await reportOf(w, run.id)).failureSummaryText!;
    expect(text).toContain('1. [Web] Giriş\nBeklenen: Çıkış düğmesi görünür\nGerçekleşen: ');
    expect(text).toContain('Adımlar:\n  1. ');
    // The closed row says what was measured: a failed assertion leaves no reason of its own.
    const [head] = rowOf(await htmlOf(w, run.id), 'Giriş').split('</summary>');
    expect(head).toContain('<span class="line">Çıkış görünür: görünmüyor</span>');
  });

  it('never carries a secret, and a mask never runs from one test into the next', async () => {
    const w = await skillWorld();
    const runId = await runOf(w, [
      {
        title: 'Birinci',
        outcome: 'failed',
        reason: 'x',
        report: { actual: 'Authorization: Bearer abcdefghijklmnop123456 gönderildi' },
      },
      { title: 'İkinci', outcome: 'failed', reason: 'parola=SentetikGizli1 yazıldı' },
    ]);
    const { failureSummaryText: text } = await reportOf(w, runId);
    expect(text).not.toMatch(/abcdefghijklmnop123456|SentetikGizli1/);
    expect(text).toContain('2. İkinci\nBeklenen: Beklenen olur.\nGerçekleşen: ');
  });

  it('stays short: a hundred failures leave room for the questions and the address', async () => {
    const w = await skillWorld();
    const base = await reportOf(w, await runOf(w, ITEMS));
    const [failed, , asked] = base.cases as [ReportCase, ReportCase, ReportCase];
    const url = 'https://studio.example.test/runs/x/report';
    const long = {
      ...failed,
      actual: 'uzun metin '.repeat(200),
      expected: 'beklenen '.repeat(200),
    };
    const text = failureSummaryText(
      {
        ...base,
        cases: [
          ...Array.from({ length: 100 }, (_, index) => ({ ...long, id: `f${index}` })),
          ...Array.from({ length: 100 }, (_, index) => ({ ...asked, id: `q${index}` })),
        ],
      },
      url,
    );
    expect(text.length).toBeLessThanOrEqual(FAILURE_SUMMARY_MAX);
    expect(text).toMatch(/BAŞARISIZ TESTLER \(100\)[\s\S]*… ve \d+ test daha \(raporda\)/);
    expect(text).toMatch(/ÜRÜNE SORULACAK \(100\)\n\n1\. \[iOS\] Tükenen ürün/);
    expect(text.endsWith(`Rapor: ${url}`)).toBe(true);
  });
});

describe('K-387: the report’s address', () => {
  const linkOf = async (config: NonNullable<Parameters<typeof world>[0]>['config']) => {
    const w = await skillWorld({ config });
    const runId = await runOf(w, ITEMS.slice(0, 1));
    const report = RunReport.parse(
      (
        await w.app.inject({
          method: 'GET',
          url: `/api/test-runs/${runId}/report`,
          headers: { 'x-forwarded-email': 'ayse@example.test' },
        })
      ).json(),
    );
    return { runId, link: /^Rapor: (.*)$/m.exec(report.failureSummaryText!)?.[1] ?? null };
  };

  it('STUDIO_PUBLIC_URL when it is set', async () => {
    const { runId, link } = await linkOf({ publicUrl: 'https://studio.example.test' });
    expect(link).toBe(`https://studio.example.test/runs/${runId}/report`);
  });

  it('config: read with and without the company sign-in; a broken one stops the start', () => {
    expect(loadConfig({ STUDIO_PUBLIC_URL: 'https://studio.example.test/' }).publicUrl).toBe(
      'https://studio.example.test',
    );
    expect(
      loadConfig({ STUDIO_DEPLOYMENT: 'pod', STUDIO_PUBLIC_URL: 'https://studio.example.test' })
        .publicUrl,
    ).toBe('https://studio.example.test');
    expect(loadConfig({}).publicUrl).toBeUndefined();
    for (const bad of [
      'studio.example.test',
      'ftp://studio.example.test',
      'http://studio.example.test',
      'https://studio.example.test/alt',
      'https://kisi:parola@studio.example.test',
      'https://studio.example.test/?a=1',
    ])
      expect(() => loadConfig({ STUDIO_PUBLIC_URL: bad }), bad).toThrow(/STUDIO_PUBLIC_URL/);
  });
});
