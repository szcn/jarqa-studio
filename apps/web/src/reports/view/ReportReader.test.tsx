import type { ReportCase, RunReport } from '@studio/contracts';
import { fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { t } from '../../i18n';
import { reportCase, reportEvidence, runReport, runSnapshot } from '../../test/reports';
import { ReportReader } from './ReportReader';

const item = (id: string, index: number, over: Partial<ReportCase> = {}): ReportCase =>
  reportCase(id, { index, title: `Test ${id}`, expected: `Beklenen ${id}.`, ...over });

const failed = (id: string, index: number, over: Partial<ReportCase> = {}): ReportCase =>
  item(id, index, {
    result: 'failed',
    category: 'unverified_failure',
    summary: `Özet ${id}.`,
    actual: `Gerçekleşen ${id}.`,
    steps: ['Sayfayı aç.', '`Kaydet` düğmesine bas.'],
    ...over,
  });

/** Two web tests, one iOS question, one Android test that was not run, one API test. */
const mixed = (): ReportCase[] => [
  failed('w1', 0, { platform: 'web', testType: 'functional' }),
  item('w2', 1, { platform: 'web', testType: 'event' }),
  item('i1', 2, {
    platform: 'ios',
    testType: 'functional',
    result: 'inconclusive',
    category: 'inconclusive',
    productQuestion: 'Satır silinsin mi, etiketle kalsın mı?',
    summary: 'Kural yazılı değil.',
  }),
  item('a1', 3, {
    platform: 'android',
    result: 'skipped',
    category: 'skipped',
    resultReason: 'Okuyucu yok. Gerçek cihaz gerekir.',
  }),
  item('p1', 4, { platform: 'api', testType: 'functional', kind: 'api' }),
];

const TEXT = 'Örnek koşu\nOrtam: Test\n\nBAŞARISIZ TESTLER (1)';

function show(report: RunReport) {
  const onOpenRecord = vi.fn();
  const view = render(<ReportReader report={report} onOpenRecord={onOpenRecord} />);
  return { ...view, onOpenRecord, user: userEvent.setup() };
}

const group = (platform: string) => screen.getByTestId(`report-group-${platform}`);
const toggleOf = (element: HTMLElement) => within(element).getAllByRole('button')[0]!;
const row = (id: string) => screen.getByTestId(`report-row-${id}`);
const shownRows = () =>
  screen
    .queryAllByTestId(/^report-row-(?!line|body|steps|record)/)
    .map((element) => element.getAttribute('data-testid')!.replace('report-row-', ''));

afterEach(() => vi.restoreAllMocks());

describe('K-386: the head of the report', () => {
  it('shows one bar per platform, the counts, and what was tested where', () => {
    show(
      runReport('run-1', {
        run: {
          title: 'Sepet testleri',
          durationMs: 65_000,
          jiraKey: 'ORN-1',
          appVersions: [{ platform: 'ios', version: '4.2.0 (318)', source: 'device' }],
        },
        verdict: {
          overall: 'failed',
          label: 'Başarısız',
          reasons: [{ code: 'failed_tests', message: '5 testten 1 tanesi başarısız.' }],
        },
        cases: mixed(),
      }),
    );
    expect(screen.getByTestId('report-title').textContent).toBe('Sepet testleri');
    expect(screen.getByTestId('report-outcome').textContent).toBe(
      'Başarısız · 5 testten 1 tanesi başarısız.',
    );
    expect(
      within(screen.getByTestId('report-bars'))
        .getAllByRole('img')
        .map((bar) => bar.getAttribute('aria-label')),
    ).toEqual([
      'Web: 1 geçti, 1 başarısız',
      'iOS: 1 ürüne sorulacak',
      'Android: 1 atlandı',
      'API: 1 geçti',
    ]);
    expect(screen.getByTestId('report-legend-passed').textContent).toBe('2 geçti');
    expect(screen.getByTestId('report-legend-question').textContent).toBe('1 ürüne sorulacak');
    expect(screen.queryByTestId('report-legend-inconclusive')).toBeNull();
    const facts = screen.getByTestId('report-facts').textContent!;
    for (const part of ['Ortam', 'iOS4.2.0 (318)', 'Tarih', 'Süre1 dk 5 sn'])
      expect(facts).toContain(part);
    expect(facts).toContain(runSnapshot().environment.baseUrl);
    expect(screen.getByTestId('report-overview').textContent).toContain('ORN-1');
  });

  it('K-390 (item 12): a partial run with nothing failed is headed "Kısmen geçti", with no other result beside it', () => {
    const partial = (counts: { passed: number; failed?: number; blocked: number }) =>
      runReport('run-1', {
        verdict: {
          overall: 'inconclusive',
          label: 'Kısmen geçti',
          result: 'inconclusive',
          source: 'agent',
          agent: { verdict: 'partial', notes: null, evidenceRefs: [] },
          reasons: [
            {
              code: 'agent_partial_pass',
              message: '2 testten 1 tanesi geçti, 1 tanesi engellendi.',
            },
          ],
        },
        cases: [
          item('a1', 0, { platform: 'android' }),
          item('i1', 1, { platform: 'ios', result: 'blocked', category: 'blocked' }),
        ],
        counts: { total: 2, failed: 0, ...counts },
      });
    const { unmount } = show(partial({ passed: 1, blocked: 1 }));
    const outcome = screen.getByTestId('report-outcome');
    expect(outcome.textContent).toBe(
      'Kısmen geçti · 2 testten 1 tanesi geçti, 1 tanesi engellendi.',
    );
    expect(outcome.getAttribute('data-partial-pass')).toBe('true');
    unmount();
    // A failed test, or no passed test: the verdict's own name, as before.
    for (const counts of [
      { passed: 1, failed: 1, blocked: 0 },
      { passed: 0, blocked: 2 },
    ]) {
      const view = show(partial(counts));
      expect(screen.getByTestId('report-outcome').textContent).toMatch(/^Belirsiz · /);
      expect(screen.getByTestId('report-outcome').hasAttribute('data-partial-pass')).toBe(false);
      view.unmount();
    }
  });

  it('K-390: names the device with the app’s version, per platform; no device, the line as before', () => {
    const { unmount } = show(
      runReport('run-1', {
        run: {
          appVersions: [{ platform: 'android', version: '4.2.1 (902)', source: 'device' }],
          devices: [
            { platform: 'ios', name: 'iPhone 16 Pro', osVersion: null, kind: 'simulator' },
            { platform: 'android', name: 'Pixel 8', osVersion: '15', kind: 'phone' },
          ],
        },
      }),
    );
    const facts = () =>
      [...screen.getByTestId('report-facts').children].map((fact) =>
        [...fact.children].map((part) => part.textContent),
      );
    expect(facts().slice(1, 3)).toEqual([
      ['iOS', 'iPhone 16 Pro (simülatör)'],
      ['Android', '4.2.1 (902) · Pixel 8, Android 15'],
    ]);
    unmount();
    show(
      runReport('run-1', {
        run: { appVersions: [{ platform: 'android', version: '4.2.1 (902)', source: 'device' }] },
      }),
    );
    expect(facts()[1]).toEqual(['Android', '4.2.1 (902)']);
    expect(facts().map(([label]) => label)).not.toContain('iOS');
  });

  it('gives the agent’s own result beside the server’s verdict', () => {
    show(
      runReport('run-1', {
        verdict: {
          overall: 'inconclusive',
          label: 'Belirsiz',
          result: 'passed',
          source: 'agent',
          reasons: [{ code: 'missing_required_check', message: 'Doğrulaması yok.' }],
        },
      }),
    );
    expect(screen.getByTestId('report-outcome').textContent).toBe(
      'Belirsiz · Doğrulaması yok. · Ajan kararı: Geçti',
    );
  });

  it('copies the server’s own text; there is no button when nothing failed or was asked', async () => {
    const { user, unmount } = show(
      runReport('run-1', { cases: mixed(), failureSummaryText: TEXT }),
    );
    const writeText = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue();
    await user.click(screen.getByTestId('report-copy-summary'));
    expect(writeText).toHaveBeenCalledWith(TEXT);
    expect(screen.getByTestId('report-copy-summary').textContent).toBe(t('common.copied'));
    unmount();
    show(runReport('run-1', { cases: [item('c1', 0)], failureSummaryText: 'Başarısız test yok.' }));
    expect(screen.queryByTestId('report-copy-summary')).toBeNull();
  });

  it('gives the text itself when the browser refuses the clipboard', async () => {
    const { user } = show(runReport('run-1', { cases: mixed(), failureSummaryText: TEXT }));
    vi.spyOn(navigator.clipboard, 'writeText').mockRejectedValue(new Error('denied'));
    await user.click(screen.getByTestId('report-copy-summary'));
    expect(screen.getByTestId('report-summary-text').textContent).toContain(TEXT);
    expect(screen.getByTestId('report-copy-summary').textContent).toBe(
      t('report.view.copySummary'),
    );
  });

  it('links the exported file', () => {
    show(runReport('run-7', { cases: mixed() }));
    expect(screen.getByTestId('report-download').getAttribute('href')).toBe(
      '/api/test-runs/run-7/report.html?download=1',
    );
  });
});

describe('K-386: the tests', () => {
  it('starts with closed platform groups; a closed test says its name, result and one sentence', async () => {
    const { user } = show(runReport('run-1', { cases: mixed() }));
    expect(shownRows()).toEqual([]);
    expect(group('web').textContent).toContain('1 başarısız');
    expect(group('web').textContent).toContain('2 test');
    await user.click(toggleOf(group('web')));
    expect(shownRows()).toEqual(['w1', 'w2']);
    expect(row('w1').textContent).toBe('Test w1Özet w1.Başarısız');
    // A passed test has no sentence of its own: what was expected is what happened.
    expect(row('w2').textContent).toBe('Test w2Beklenen w2.Geçti 4 sn');
    await user.click(toggleOf(group('ios')));
    expect(row('i1').getAttribute('data-status')).toBe('question');
    expect(row('i1').textContent).toBe('Test i1Kural yazılı değil.Ürüne sorulacak');
  });

  it('opens a test on what was done, what happened, then what was expected', async () => {
    const { user, onOpenRecord } = show(runReport('run-1', { cases: mixed() }));
    await user.click(toggleOf(group('web')));
    await user.click(toggleOf(row('w1')));
    expect(
      within(screen.getByTestId('report-row-steps'))
        .getAllByRole('listitem')
        .map((step) => step.textContent),
    ).toEqual(['1Sayfayı aç.', '2Kaydet düğmesine bas.']);
    const boxes = within(row('w1')).getAllByTestId(/^report-box-/);
    expect(boxes.map((box) => box.textContent)).toEqual([
      'GerçekleşenÖzet w1.Gerçekleşen w1.',
      'BeklenenBeklenen w1.',
    ]);
    // The sentence of the closed row is in the box now, not twice on the screen.
    expect(within(row('w1')).queryByTestId('report-row-line')).toBeNull();
    await user.click(within(row('w1')).getByTestId('report-row-record'));
    expect(onOpenRecord).toHaveBeenCalledWith('w1');
  });

  it('asks the product question first, and says why a test was not run', async () => {
    const { user } = show(runReport('run-1', { cases: mixed() }));
    await user.click(screen.getByTestId('report-open-all'));
    await user.click(toggleOf(row('i1')));
    expect(
      within(row('i1'))
        .getAllByTestId(/^report-box-/)
        .map((box) => box.textContent),
    ).toEqual([
      'Ürüne sorulacakSatır silinsin mi, etiketle kalsın mı?',
      'GerçekleşenKural yazılı değil.',
      'BeklenenBeklenen i1.',
    ]);
    await user.click(toggleOf(row('a1')));
    expect(within(row('a1')).getByTestId('report-box-reason').textContent).toBe(
      'Neden koşulmadıOkuyucu yok.Gerçek cihaz gerekir.',
    );
  });

  it('keeps the ordinary word for an inconclusive test without a question', async () => {
    const { user } = show(
      runReport('run-1', {
        cases: [item('c1', 0, { result: 'inconclusive', category: 'inconclusive' })],
      }),
    );
    expect(screen.getByTestId('report-legend-inconclusive').textContent).toBe('1 belirsiz');
    expect(row('c1').textContent).toContain('Belirsiz');
    await user.click(toggleOf(row('c1')));
    expect(within(row('c1')).queryByTestId('report-box-question')).toBeNull();
  });

  it('filters by result, platform and type; a filter opens the groups it leaves', async () => {
    const { user } = show(runReport('run-1', { cases: mixed() }));
    await user.click(screen.getByTestId('report-filter-status-passed'));
    expect(shownRows()).toEqual(['w2', 'p1']);
    expect(group('web').textContent).toContain('1 / 2 test');
    await user.click(screen.getByTestId('report-filter-platform-api'));
    expect(shownRows()).toEqual(['p1']);
    await user.click(screen.getByTestId('report-filter-type-event'));
    expect(shownRows()).toEqual([]);
    expect(screen.getByTestId('report-tests-no-match').textContent).toBe(t('report.view.noMatch'));
    await user.click(screen.getByTestId('report-filter-clear'));
    // Back to the closed groups.
    expect(shownRows()).toEqual([]);
    expect(group('web').textContent).toContain('2 test');
    // A test without a type can be asked for as well.
    await user.click(screen.getByTestId('report-filter-type-none'));
    expect(shownRows()).toEqual(['a1']);
  });

  it('filters from the counts above, and undoes it with the same press', async () => {
    const { user } = show(runReport('run-1', { cases: mixed() }));
    const legend = screen.getByTestId('report-legend-failed');
    await user.click(legend);
    expect(legend.getAttribute('aria-pressed')).toBe('true');
    expect(shownRows()).toEqual(['w1']);
    await user.click(legend);
    expect(screen.getByTestId('report-tests').getAttribute('data-shown')).toBe('5');
  });

  it('"Hepsini aç" opens the groups; where there is one group, its tests', async () => {
    const { user, unmount } = show(runReport('run-1', { cases: mixed() }));
    const all = () => screen.getByTestId('report-open-all');
    await user.click(all());
    expect(shownRows()).toEqual(['w1', 'w2', 'i1', 'a1', 'p1']);
    expect(all().textContent).toBe(t('report.view.closeAll'));
    await user.click(all());
    expect(shownRows()).toEqual([]);
    unmount();
    show(runReport('run-1', { cases: mixed().slice(0, 2) }));
    expect(shownRows()).toEqual(['w1', 'w2']);
    expect(screen.queryAllByTestId('report-row-body')).toHaveLength(0);
    await user.click(all());
    expect(screen.queryAllByTestId('report-row-body')).toHaveLength(2);
    await user.click(all());
    expect(screen.queryAllByTestId('report-row-body')).toHaveLength(0);
  });

  it('offers a search only for more than 40 tests; it reads the texts of a test', async () => {
    const many = (count: number) =>
      Array.from({ length: count }, (_, index) => item(`c${index}`, index, { platform: 'web' }));
    const { unmount } = show(runReport('run-1', { cases: many(40) }));
    expect(screen.queryByTestId('report-search')).toBeNull();
    unmount();
    const { user } = show(
      runReport('run-1', {
        cases: [...many(40), failed('son', 40, { summary: 'IŞIK kapalı kalıyor.' })],
      }),
    );
    await user.type(screen.getByTestId('report-search'), 'ışık');
    expect(shownRows()).toEqual(['son']);
  });
});

describe('K-386: a run recorded before these fields', () => {
  it('has no empty heading, no empty filter and no leftover word', async () => {
    const { user, container } = show(
      runReport('run-1', {
        cases: [
          item('c1', 0),
          item('c2', 1, { result: 'failed', category: 'unverified_failure', durationMs: null }),
          item('c3', 2, { result: null, category: 'open', state: 'running', durationMs: null }),
        ],
        run: { durationMs: null },
      }),
    );
    expect(screen.getByTestId('report-group-none').textContent).toContain(
      t('report.view.allTests'),
    );
    expect(screen.queryByTestId('report-filter-platform-all')).toBeNull();
    expect(screen.queryByTestId('report-filter-type-all')).toBeNull();
    expect(screen.getByTestId('report-facts').textContent).not.toContain(t('report.view.duration'));
    await user.click(screen.getByTestId('report-open-all'));
    expect(container.textContent).not.toMatch(/undefined|null|NaN/);
    for (const heading of container.querySelectorAll('h4')) {
      expect(heading.textContent).not.toBe('');
      expect(heading.nextElementSibling, heading.textContent!).not.toBeNull();
    }
    expect(screen.queryByTestId('report-row-steps')).toBeNull();
  });

  it('says so when the run has no test', () => {
    show(runReport('run-1', { cases: [], counts: { total: 0, passed: 0 } }));
    expect(screen.getByTestId('report-tests-none').textContent).toBe(t('report.view.none'));
    expect(screen.queryByTestId('report-bars')).toBeNull();
  });
});

describe('K-386: screenshots', () => {
  const withShots = () =>
    runReport('run-1', {
      cases: [failed('c1', 0, { platform: 'ios' })],
      evidence: [
        reportEvidence('e1', { caseId: 'c1', title: 'Sepet boş' }),
        reportEvidence('e2', { caseId: 'c1', title: 'mobile:mobile_tap ekran görüntüsü' }),
        reportEvidence('gizli', { caseId: 'c1', sensitive: true, export: 'omitted_sensitive' }),
        reportEvidence('yok', { caseId: 'c1', missing: true, export: 'omitted_missing' }),
        reportEvidence('kayit', { caseId: 'c1', type: 'log', title: 'Günlük' }),
        reportEvidence('serbest', { caseId: null, title: 'Açılış', sha256: 'b'.repeat(64) }),
        // The agent's saved copy of a test's picture (the same file): not shown a second time.
        reportEvidence('kopya', { caseId: null, title: 'Ajan ekran görüntüsü: out/giris.png' }),
      ],
    });
  const sources = (element: HTMLElement) =>
    [...element.querySelectorAll('img')].map((image) => image.getAttribute('src'));

  it('reads a test’s pictures when it is opened; never a sensitive or a missing one', async () => {
    const { user } = show(withShots());
    expect(sources(row('c1'))).toEqual([]);
    await user.click(toggleOf(row('c1')));
    expect(sources(row('c1'))).toEqual(['/api/evidence/e1/content', '/api/evidence/e2/content']);
    expect(screen.getByTestId('report-shot-e1').textContent).toBe('Sepet boş');
    // A title that is only the tool's name says nothing to the reader.
    expect(screen.getByTestId('report-shot-e2').textContent).toBe('Ekran 2');
    expect(screen.getByTestId('report-shot-gizli').textContent).toContain(
      t('report.view.shotSensitive'),
    );
    expect(screen.getByTestId('report-shot-yok').textContent).toContain(
      t('report.view.shotMissing'),
    );
    // A picture of no test is not lost.
    expect(sources(screen.getByTestId('report-loose-shots'))).toEqual([
      '/api/evidence/serbest/content',
    ]);
  });

  it('K-390: a picture wider than tall leaves room for the next one; a tall one stays', async () => {
    const { user } = show(
      runReport('run-1', {
        cases: [failed('c1', 0, { platform: 'web' }), failed('c2', 1, { platform: 'ios' })],
        evidence: ['e1', 'e2', 'e3'].map((id) =>
          reportEvidence(id, { caseId: id === 'e3' ? 'c2' : 'c1' }),
        ),
      }),
    );
    await user.click(toggleOf(group('web')));
    await user.click(toggleOf(group('ios')));
    await user.click(toggleOf(row('c1')));
    await user.click(toggleOf(row('c2')));
    const shot = (id: string) => screen.getByTestId(`report-shot-${id}`);
    const load = (id: string, width: number, height: number) => {
      const image = shot(id).querySelector('img')!;
      Object.defineProperty(image, 'naturalWidth', { value: width });
      Object.defineProperty(image, 'naturalHeight', { value: height });
      fireEvent.load(image);
    };
    expect(shot('e1').className).not.toContain('max-w-[88%]');
    load('e1', 1280, 800);
    load('e2', 390, 844);
    // A phone test's strip is narrow already: its pictures keep their width.
    load('e3', 844, 390);
    expect(shot('e1').className.split(' ')).toEqual(
      expect.arrayContaining(['w-80', 'max-w-[88%]']),
    );
    expect(shot('e2').className).not.toContain('max-w-[88%]');
    expect(shot('e3').className.split(' ')).toContain('w-40');
    expect(shot('e3').className).not.toContain('max-w-[88%]');
  });

  it('shows one large, moves with the arrow keys and closes with Esc', async () => {
    const { user } = show(withShots());
    await user.click(toggleOf(row('c1')));
    await user.click(screen.getByRole('button', { name: 'Görüntüyü büyüt: Sepet boş' }));
    const dialog = await screen.findByRole('dialog');
    expect(dialog.textContent).toContain('Sepet boş');
    expect(dialog.textContent).toContain('1 / 2');
    const large = () => screen.getByTestId('report-shot-large').getAttribute('src');
    expect(large()).toBe('/api/evidence/e1/content');
    await user.keyboard('{ArrowRight}');
    expect(large()).toBe('/api/evidence/e2/content');
    await user.keyboard('{ArrowRight}');
    expect(large()).toBe('/api/evidence/e2/content');
    await user.click(screen.getByTestId('report-shot-previous'));
    expect(large()).toBe('/api/evidence/e1/content');
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});

describe('K-396: one environment cause is said once', () => {
  const LINE = 'Test tarayıcısı açılmadı. Ortam sorunu; 3 senaryo koşulmadı.';
  const blocked = (id: string, index: number, over: Partial<ReportCase> = {}): ReportCase =>
    item(id, index, {
      platform: 'web',
      result: 'blocked',
      category: 'blocked',
      resultReason: 'Tarayıcı başlatılamadı (Chromium: "No usable sandbox").',
      ...over,
    });
  const issue = (caseIds: string[]): RunReport['environmentIssue'] => ({
    code: 'browser_unavailable',
    caseIds,
    text: LINE,
  });

  it('shows the server’s line above the overview; nothing when there is no issue', () => {
    const cases = [blocked('b1', 0), blocked('b2', 1), blocked('b3', 2)];
    const view = show(runReport('run-1', { cases, environmentIssue: issue(['b1', 'b2', 'b3']) }));
    const notice = screen.getByTestId('report-environment-issue');
    expect(notice.textContent).toBe(LINE);
    expect(screen.getAllByText(LINE)).toHaveLength(1);
    expect(
      notice.compareDocumentPosition(screen.getByTestId('report-overview')) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    view.unmount();

    show(runReport('run-1', { cases }));
    expect(screen.queryByTestId('report-environment-issue')).toBeNull();
    // A report from before the field has none either.
    expect(runReport('run-1', { cases }).environmentIssue).toBeNull();
  });

  it('K-399: a site that could not be reached is said the same way, also with no test at all', () => {
    const text =
      'Studio sunucusu test sitesine ulaşamadı: https://test.example.test, adres bulunamadı (DNS). Ortam sorunu (ağ izni, VPN ya da adres); hiçbir senaryo koşulmadı.';
    show(
      runReport('run-1', {
        cases: [],
        environmentIssue: { code: 'environment_unreachable', caseIds: [], text },
      }),
    );
    const notice = screen.getByTestId('report-environment-issue');
    expect(notice.textContent).toBe(text);
    expect(screen.getAllByText(text)).toHaveLength(1);
    expect(
      notice.compareDocumentPosition(screen.getByTestId('report-overview')) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  it('the group made only of those tests starts closed, counts as before, and opens by hand', async () => {
    const cases = [blocked('b1', 0), blocked('b2', 1), blocked('b3', 2)];
    const { user } = show(
      runReport('run-1', { cases, environmentIssue: issue(['b1', 'b2', 'b3']) }),
    );
    expect(toggleOf(group('web')).getAttribute('aria-expanded')).toBe('false');
    expect(shownRows()).toEqual([]);
    // Nothing is hidden from the counts.
    expect(screen.getByTestId('report-tests').getAttribute('data-total')).toBe('3');
    expect(screen.getByTestId('report-tests').getAttribute('data-shown')).toBe('3');
    expect(screen.getByTestId('report-legend-blocked').getAttribute('data-count')).toBe('3');
    expect(group('web').textContent).toContain(t('report.view.testCount', { count: 3 }));

    await user.click(toggleOf(group('web')));
    expect(shownRows()).toEqual(['b1', 'b2', 'b3']);
    expect(toggleOf(row('b1')).getAttribute('aria-expanded')).toBe('false');
    await user.click(toggleOf(row('b1')));
    expect(within(row('b1')).getByTestId('report-row-body')).toBeTruthy();
  });

  it('"Hepsini aç" opens that group and its tests', async () => {
    const cases = [blocked('b1', 0), blocked('b2', 1)];
    const { user } = show(runReport('run-1', { cases, environmentIssue: issue(['b1', 'b2']) }));
    await user.click(screen.getByTestId('report-open-all'));
    expect(toggleOf(group('web')).getAttribute('aria-expanded')).toBe('true');
    expect(screen.getAllByTestId('report-row-body')).toHaveLength(2);
  });

  it('a group that also holds a test that ran stays open, its tests closed as always', () => {
    const cases = [item('w1', 0, { platform: 'web' }), blocked('b1', 1), blocked('b2', 2)];
    show(runReport('run-1', { cases, environmentIssue: issue(['b1', 'b2']) }));
    expect(toggleOf(group('web')).getAttribute('aria-expanded')).toBe('true');
    expect(shownRows()).toEqual(['w1', 'b1', 'b2']);
    expect(screen.queryByTestId('report-row-body')).toBeNull();
  });
});
